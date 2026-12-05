"""Exercise detached editor replacements through the installed launcher contract."""

import fcntl
import json
import os
from pathlib import Path
import select
import shlex
import shutil
import socket
import subprocess
import tempfile
import unittest

from favicon_test import helper_prefix

PLUGIN = Path(__file__).resolve().parents[1]

# Keep a native editor executable and argv visible to Linux, just like Qt. The
# paired Python driver handles fixture I/O while this process owns its lifetime.
EDITOR = """
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>
extern char **environ;
int main(int argc, char **argv) {
    char *args[32] = {"python3", "editor.py"};
    if (argc > 29) return 125;
    for (int i = 0; i < argc; i++) args[i + 2] = argv[i];
    pid_t pid;
    int status;
    if (posix_spawnp(&pid, "python3", NULL, NULL, args, environ) ||
        waitpid(pid, &status, 0) != pid || !WIFEXITED(status)) return 125;
    return WEXITSTATUS(status);
}
"""

DRIVER = """
import os, socket, subprocess, sys
from pathlib import Path
program, *args = sys.argv[1:]
with socket.socket(socket.AF_UNIX) as sock:
    sock.settimeout(8)
    sock.connect("events")
    role = args[3] if "--editor" in args else args[0]
    sock.sendall(f"{role} {os.getppid()}".encode())
    choice = sock.recv(32).decode()
    if choice in ("overlay", "window", "hold"):
        mode = "window" if choice == "hold" else choice
        subprocess.Popen([program, "--file", "/private/edit.png", "--editor", mode,
                          "--handoff-monitor", "test display", "--handoff-token", "a"*32],
                         start_new_session=True)
        if choice == "hold" and sock.recv(32) == b"fail":
            sys.exit(17)
    elif choice == "save":
        Path(os.environ["OMASNAP_SCREENSHOT_DIR"], "export.png").write_bytes(b"edited")
        subprocess.Popen([program, "--pin", "/private/pinned.png"], start_new_session=True)
    elif choice == "fail":
        sys.exit(17)
"""


class EditorHandoffTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.program = self.root / "omasnap"
        subprocess.run(["cc", "-x", "c", "-", "-o", self.program], input=EDITOR, text=True, check=True, timeout=10)
        (self.root / "editor.py").write_text(DRIVER)
        self.events = socket.socket(socket.AF_UNIX)
        self.addCleanup(self.events.close)
        self.events.bind(str(self.root / "events"))
        self.events.listen()
        self.events.settimeout(5)

        self.store = self.root / "store"
        session = self.store / "opened-images" / "12-34"
        session.mkdir(parents=True)
        self.image = session / "input.png"
        self.image.write_bytes(b"private")
        (session / "edit.json").write_text("{}")
        self.output = self.store / "recovered-edits" / session.name / "output"
        self.output.mkdir(parents=True, mode=0o700)
        install = self.root / "bin"
        native = install / os.uname().machine
        native.mkdir(parents=True)
        self.launcher = install / "edit-notification-image"
        shutil.copy(PLUGIN / "bin" / self.launcher.name, self.launcher)
        helper = native / "foamy-notification-center-helper"
        helper.write_text(
            "#!/bin/sh\n"
            f'case $1 in edit-omasnap | hold-edit) exec {shlex.join(helper_prefix())} "$@" ;; esac\n'
            'if [ "$1" = picture ]; then cat "$HOME/picture"; exit; fi\n'
            'test "$1" = finish-edit || exit 1\n'
            'printf "%s" "$4" > "$HOME/status"\n'
            'if test -f "$OUTPUT/export.png"; then cat "$OUTPUT/export.png" > "$HOME/saved"; fi\n'
            'if [ "$4" != 0 ]; then python3 "$HOME/finish.py" "$4" || exit 1; fi\n'
            """echo '{"ok":true}'\n"""
        )
        # Let the test release failed-editor cleanup independently of the click.
        (self.root / "finish.py").write_text(
            "import os, socket, sys\n"
            "with socket.socket(socket.AF_UNIX) as sock:\n"
            "    sock.settimeout(5)\n"
            "    sock.connect('events')\n"
            "    sock.sendall(f'finish-{sys.argv[1]} {os.getpid()}'.encode())\n"
            "    sock.recv(32)\n"
        )
        helper.chmod(0o700)
        notice = self.root / "omarchy-notification-send"
        notice.write_text("#!/bin/sh\nexit 0\n")
        notice.chmod(0o700)
        self.env = {
            "HOME": str(self.root),
            "PATH": f"{self.root}:/usr/bin",
            "NC_STORE": str(self.store),
            "OUTPUT": str(self.output),
        }

    def event(self, role):
        peer, _ = self.events.accept()
        self.addCleanup(peer.close)
        peer.settimeout(5)
        received, pid = peer.recv(128).decode().split()
        self.assertEqual(received, role)
        return peer, int(pid)

    def switch(self, peer, pid, mode):
        # Once the old editor exits, the open successor alone owns the session.
        descriptor = os.pidfd_open(pid)
        try:
            peer.sendall(mode.encode())
            self.assertTrue(select.select([descriptor], [], [], 5)[0], "old editor did not exit")
        finally:
            os.close(descriptor)
        return self.event(mode)

    def launch(self):
        proc = subprocess.Popen(
            [self.launcher, self.image],
            env=self.env,
            cwd=self.root,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(proc.wait, 5)
        self.addCleanup(proc.kill)
        return proc

    def test_save_after_two_switches_finishes_while_pin_is_open(self):
        proc = self.launch()
        peer, pid = self.event("--file")
        peer, pid = self.switch(peer, pid, "window")
        peer, _ = self.switch(peer, pid, "overlay")
        peer.sendall(b"save")
        pin, _ = self.event("--pin")
        try:
            self.assertEqual(proc.wait(5), 0)
            self.assertEqual((self.root / "saved").read_bytes(), b"edited")
            self.assertEqual((self.root / "status").read_text(), "0")
        finally:
            pin.sendall(b"close")

    def test_replacement_editor_keeps_the_session_locked(self):
        proc = self.launch()
        peer, pid = self.event("--file")
        peer, _ = self.switch(peer, pid, "window")
        # The first editor has exited. Recovery of abandoned sessions must
        # still see this one as active.
        with open(self.image.with_name("edit.json"), "rb") as record:
            with self.assertRaises(BlockingIOError, msg="an open replacement editor left its session unlocked"):
                fcntl.flock(record, fcntl.LOCK_EX | fcntl.LOCK_NB)
            peer.sendall(b"cancel")
            self.assertEqual(proc.wait(5), 0)
            fcntl.flock(record, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_cancel_keeps_session_pending_until_replacement_exits(self):
        proc = self.launch()
        peer, pid = self.event("--file")
        peer, _ = self.switch(peer, pid, "window")
        with self.assertRaises(subprocess.TimeoutExpired, msg="finalized while the replacement editor was open"):
            proc.wait(0.25)
        peer.sendall(b"cancel")
        self.assertEqual(proc.wait(5), 0)
        self.assertEqual((self.root / "status").read_text(), "0")
        self.assertFalse((self.root / "saved").exists())

    def test_failed_outgoing_editor_waits_for_its_live_successor(self):
        proc = self.launch()
        first, pid = self.event("--file")
        first.sendall(b"hold")
        replacement, _ = self.event("window")
        descriptor = os.pidfd_open(pid)
        try:
            first.sendall(b"fail")
            self.assertTrue(select.select([descriptor], [], [], 5)[0])
            with self.assertRaises(subprocess.TimeoutExpired):
                proc.wait(0.25)
        finally:
            os.close(descriptor)
            replacement.sendall(b"cancel")
        self.assertEqual(proc.wait(5), 17)
        finalizer, _ = self.event("finish-17")
        finalizer.sendall(b"done")

    def test_unidentified_failed_successor_does_not_authorize_save_back(self):
        proc = self.launch()
        first, _ = self.event("--file")
        first.sendall(b"hold")
        successor, pid = self.event("window")
        (self.output / "export.png").write_bytes(b"potentially unfinished")
        descriptor = os.pidfd_open(pid)
        try:
            successor.sendall(b"fail")
            self.assertTrue(select.select([descriptor], [], [], 5)[0])
        finally:
            os.close(descriptor)
        first.sendall(b"close")
        self.assertNotEqual(proc.wait(5), 0)
        finish, _ = self.event("finish-1")
        finish.sendall(b"done")
        self.assertEqual((self.output / "export.png").read_bytes(), b"potentially unfinished")

    def test_initial_editor_failure_reaches_launcher(self):
        proc = self.launch()
        peer, _ = self.event("--file")
        peer.sendall(b"fail")
        self.assertEqual(proc.wait(5), 17)
        peer, _ = self.event("finish-17")
        peer.sendall(b"done")

    def test_failed_exec_reaches_click_before_cleanup_finishes(self):
        opener = self.launcher.with_name("open-notification-image")
        shutil.copy(PLUGIN / "bin" / opener.name, opener)
        revision = "a" * 64
        (self.root / "picture").write_text(
            json.dumps({"ok": True, "file": str(self.image), "copy": False, "edit": True, "revision": revision})
        )
        self.program.write_text("#!/missing-editor-interpreter\n")
        run = subprocess.run(
            ["/bin/bash", opener, "edit-screenshot", "1-1", revision],
            env=self.env,
            cwd=self.root,
            capture_output=True,
            timeout=5,
            check=False,
        )
        self.assertEqual(run.returncode, 1, "the click accepted an editor that could not execute")
        self.assertEqual(run.stdout, b"")
        peer, _ = self.event("finish-127")
        peer.sendall(b"done")
