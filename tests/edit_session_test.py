"""Exercise the editor boundary with a private home and a synthetic session."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import unittest
import zlib

from favicon_test import helper_prefix, png

PLUGIN = Path(__file__).resolve().parents[1]


def png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def with_text(accepted, value):
    return accepted[:-12] + png_chunk(b"tEXt", b"Comment\0" + value) + accepted[-12:]


def rgb_png(width, height, compression):
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    pixels = zlib.compress(bytes((1 + 3 * width) * height), level=compression)
    return b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", header) + png_chunk(b"IDAT", pixels) + png_chunk(b"IEND", b"")


def finish(store, image, *args, path=None):
    run = subprocess.run(
        [*helper_prefix(), "finish-edit", image, "omasnap", "0", *args],
        env={**os.environ, "NC_STORE": str(store), "PATH": os.environ["PATH"] if path is None else path},
        capture_output=True,
        text=True,
        timeout=6,
        check=True,
    )
    return json.loads(run.stdout)


def prepare_session(store, original, edited, session_name):
    session = store / "opened-images" / session_name
    session.mkdir(parents=True, mode=0o700)
    output = store / "recovered-edits" / session.name / "output"
    output.mkdir(mode=0o700, parents=True)
    image = session / "input.png"
    accepted = original.read_bytes()
    image.write_bytes(accepted)
    render = output / "save.png"
    render.write_bytes(edited)
    meta = original.stat()
    opened = image.stat()
    (session / "edit.json").write_text(
        json.dumps(
            {
                "path": str(original),
                "sha256": hashlib.sha256(accepted).hexdigest(),
                "dev": meta.st_dev,
                "ino": meta.st_ino,
                "ctime": meta.st_ctime_ns // 1000000000,
                "ctimeNsec": meta.st_ctime_ns % 1000000000,
                "inputVersion": f"{opened.st_dev}:{opened.st_ino}:{opened.st_ctime_ns // 1000000000}:{opened.st_ctime_ns % 1000000000}",
            }
        )
    )

    return image, render


def prepare_export(base, accepted, edited, *, in_store=False):
    store = base / "store"
    store.mkdir(mode=0o700)
    original = (store if in_store else base) / "old capture <1>.png"
    original.write_bytes(accepted)
    image, render = prepare_session(store, original, edited, "123-456")
    return store, image, original, render


class EditSessionTests(unittest.TestCase):
    def test_omasnap_gets_the_private_image_and_a_session_specific_export_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = root / "store"
            session = store / "opened-images" / "one"
            session.mkdir(parents=True, mode=0o700)
            output = store / "recovered-edits" / session.name / "output"
            output.mkdir(mode=0o700, parents=True)
            image = session / "input.png"
            image.write_bytes(b"private input")
            image.chmod(0o600)
            manifest = session / "edit.json"
            manifest.write_text("{}")
            manifest.chmod(0o600)
            commands = root / "bin"
            commands.mkdir()
            fake = commands / "omasnap"
            fake.write_text('#!/bin/bash\nprintf "%s\\n" "$#" "$1" "$2" "$OMASNAP_SCREENSHOT_DIR" > "$HOME/call"\n')
            fake.chmod(0o700)
            plugin_bin = root / "plugin" / "bin"
            native = plugin_bin / os.uname().machine
            native.mkdir(parents=True)
            launcher = plugin_bin / "edit-notification-image"
            launcher.write_bytes((PLUGIN / "bin" / launcher.name).read_bytes())
            helper = native / "foamy-notification-center-helper"
            editor_dispatch = '#!/bin/bash\nif [[ $1 == edit-omasnap ]]; then exec "$2" --file "$3"; fi\n'
            helper.write_text(
                editor_dispatch + 'printf "%s\\n" "$@" > "$HOME/finish"\necho \'{"ok":true,"saved":false}\'\n'
            )
            helper.chmod(0o700)
            notice = commands / "omarchy-notification-send"
            notice.write_text('#!/bin/bash\nprintf "%s\\n" "$@" > "$HOME/notice"\n')
            notice.chmod(0o700)
            env = {"HOME": str(root), "NC_STORE": str(store), "PATH": f"{commands}:/usr/bin"}
            result = subprocess.run(
                ["/bin/bash", launcher, image], env=env, capture_output=True, timeout=5, check=False
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((root / "call").read_text().splitlines(), ["2", "--file", str(image), str(output)])
            self.assertEqual((root / "finish").read_text().splitlines(), ["finish-edit", str(image), "omasnap", "0"])

            helper.write_text(editor_dispatch + 'echo \'{"ok":true,"kept":"/private/edited <copy>.png"}\'\n')
            result = subprocess.run(
                ["/bin/bash", launcher, image], env=env, capture_output=True, timeout=5, check=False
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("/private/edited &lt;copy&gt;.png", (root / "notice").read_text())

            dialog = commands / "zenity"
            dialog.write_text('#!/bin/bash\nprintf "%s\\n" "$@" > "$HOME/dialog"\nexit "$DIALOG_EXIT"\n')
            dialog.chmod(0o700)
            token = "a" * 64
            question = json.dumps({"ok": True, "confirm": "/home/fixture/old <file>.png", "token": token})
            helper.write_text(
                editor_dispatch + 'printf "%s\\n" "$@" > "$HOME/finish"\n'
                'if [[ $# == 4 ]]; then printf "%s\\n" "$QUESTION"; else echo \'{"ok":true,"saved":true}\'; fi\n'
            )
            for dialog_status, choice in (("0", "replace"), ("1", "keep")):
                result = subprocess.run(
                    ["/bin/bash", launcher, image],
                    env={**env, "QUESTION": question, "DIALOG_EXIT": dialog_status},
                    capture_output=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                args = (root / "dialog").read_text().splitlines()
                self.assertIn("--default-cancel", args)
                self.assertIn("--no-markup", args)
                self.assertIn("/home/fixture/old <file>.png", args)
                self.assertEqual((root / "finish").read_text().splitlines()[-2:], [choice, token])

    def test_unusable_export_keeps_the_original_and_reports_the_export_for_recovery(self):
        original_png = png()
        # These containers have a valid IHDR and IEND. The 2x2 image has only
        # one pixel, and a second IEND follows the end of the other image.
        warning = bytearray(with_text(original_png, b"edit"))
        warning[-13] ^= 1  # CRC of tEXt: some decoders return pixels with a warning.
        for label, edited in (
            ("short scanlines", png(2, 2)),
            ("trailing chunk", original_png + original_png[-12:]),
            ("bad metadata CRC", warning),
            ("animation", original_png[:33] + png_chunk(b"acTL", struct.pack(">II", 1, 0)) + original_png[33:]),
            ("outside decoder limits", rgb_png(8193, 1, 9)),
            ("decoder unavailable", original_png),
        ):
            with self.subTest(label=label), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                store, image, original, render = prepare_export(base, original_png, edited)
                result = finish(store, image, path=str(base) if label == "decoder unavailable" else None)
                self.assertEqual(result.get("kept"), str(render), result)
                self.assertEqual(render.read_bytes(), edited)
                self.assertEqual(original.read_bytes(), original_png)
                self.assertFalse(list(base.glob("Screenshot-before-edit-*.png")))

    def test_older_screenshot_needs_confirmation_for_the_opened_file_and_edit(self):
        for decision in ("replace", "keep", "changed-original", "changed-edit", "occupied-backup", "store-alias"):
            with self.subTest(decision=decision), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                accepted = png()
                edited = with_text(accepted, b"edit")
                later = with_text(accepted, b"later")
                store, image, original, render = prepare_export(
                    base, accepted, edited, in_store=decision == "store-alias"
                )
                if decision == "store-alias":
                    alias = base / "state-link"
                    alias.symlink_to(store, target_is_directory=True)
                    kept = finish(alias, image)
                    self.assertIn("kept", kept, "a screenshot in Center state was offered for replacement")
                    self.assertEqual(Path(kept["kept"]).read_bytes(), edited)
                    self.assertEqual(original.read_bytes(), accepted)
                    continue
                question = finish(store, image)
                if shutil.which("magick") is None:
                    self.assertEqual(question.get("kept"), str(render), question)
                    self.assertEqual(original.read_bytes(), accepted)
                    self.assertEqual(render.read_bytes(), edited)
                    continue
                self.assertEqual(question.get("confirm"), str(original), question)
                self.assertEqual(original.read_bytes(), accepted)
                self.assertEqual(render.read_bytes(), edited)
                if decision == "changed-original":
                    original.write_bytes(later)
                if decision == "changed-edit":
                    render.write_bytes(later)
                collision = base / "Screenshot-before-edit-123-456.png"
                if decision == "occupied-backup":
                    collision.write_bytes(later)
                result = finish(store, image, "keep" if decision == "keep" else "replace", question["token"])
                if decision == "replace":
                    self.assertTrue(result.get("saved"), result)
                    self.assertEqual(original.read_bytes(), edited)
                    original.write_bytes(later)
                    self.assertEqual(render.read_bytes(), edited, "Copy Path must still resolve after Save")
                    render.write_bytes(later)
                    self.assertEqual(
                        Path(result["kept"]).read_bytes(), edited, "keep the edit independently of both names"
                    )
                    self.assertEqual(Path(result["previous"]).read_bytes(), accepted)
                    for name in ("input.png", "edit.json"):
                        self.assertFalse(Path(result["kept"]).with_name(name).exists())

                else:
                    self.assertEqual(Path(result["kept"]).read_bytes(), later if decision == "changed-edit" else edited)
                    self.assertEqual(original.read_bytes(), later if decision == "changed-original" else accepted)
                    if decision == "occupied-backup":
                        self.assertEqual(collision.read_bytes(), later)
                        self.assertNotIn(str(collision), result.get("recovery", []))

    def test_valid_large_export_can_replace_the_confirmed_screenshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            # A 12 MiB PNG needs more spool space than a 5 MiB sender image.
            accepted = png()
            edited = rgb_png(4096, 1024, 0)
            store, image, original, render = prepare_export(Path(tmp), accepted, edited)
            question = finish(store, image)
            if shutil.which("magick") is None:
                self.assertEqual(question.get("kept"), str(render), question)
                self.assertEqual(original.read_bytes(), accepted)
                return
            result = finish(store, image, "replace", question["token"])
            self.assertTrue(result.get("saved"), result)
            self.assertEqual(original.read_bytes(), edited)
            self.assertEqual(Path(result["previous"]).read_bytes(), accepted)

    def test_multiple_exports_are_kept_and_an_oversized_batch_stays_recoverable(self):
        for count in (2, 65):
            with self.subTest(count=count), tempfile.TemporaryDirectory() as tmp:
                store = Path(tmp) / "store"
                session = store / "opened-images" / "21-43"
                session.mkdir(parents=True, mode=0o700)
                image = session / "input.png"
                image.write_bytes(png())
                (session / "edit.json").write_text("{}")
                output = store / "recovered-edits" / session.name / "output"
                output.mkdir(parents=True, mode=0o700)
                for index in range(count):
                    (output / f"{index}.png").write_bytes(png())
                if count == 2:
                    self.assertEqual(Path(finish(store, image)["kept"]), output)
                else:
                    with self.assertRaises(subprocess.CalledProcessError):
                        finish(store, image)
                    self.assertTrue(image.exists())
                self.assertEqual(sum(1 for path in output.iterdir() if path.read_bytes() == png()), count)

    def test_cancel_cleans_the_session_and_a_conflict_preserves_every_edit(self):
        for case in ("cancel", "conflict", "changed-input", "unexpected-file"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                store = base / "store"
                session = store / "opened-images" / "101-12345"
                session.mkdir(parents=True, mode=0o700)
                output = store / "recovered-edits" / session.name / "output"
                output.mkdir(mode=0o700, parents=True)
                original = base / "screenshot.png"
                original.write_bytes(b"newer original")
                image = session / "input.png"
                image.write_bytes(b"accepted bytes")
                meta = image.stat()
                (session / "edit.json").write_text(
                    json.dumps(
                        {
                            "path": str(original),
                            "sha256": hashlib.sha256(b"old original").hexdigest(),
                            "inputVersion": f"{meta.st_dev}:{meta.st_ino}:{meta.st_ctime_ns // 1000000000}:{meta.st_ctime_ns % 1000000000}",
                        }
                    )
                )
                if case == "conflict":
                    (output / "render.png").write_bytes(b"edited bytes")
                if case == "changed-input":
                    image.write_bytes(b"edited in place")
                if case == "unexpected-file":
                    (session / "notes").write_text("user data")
                if case == "cancel":
                    locked = os.open(session, os.O_RDONLY | os.O_DIRECTORY)
                    try:
                        fcntl.flock(locked, fcntl.LOCK_EX)
                        with self.assertRaises(subprocess.CalledProcessError):
                            finish(store, image)
                        self.assertTrue(image.exists(), "a second helper cleaned an active editing session")
                    finally:
                        os.close(locked)
                run = subprocess.run(
                    [*helper_prefix(), "finish-edit", image, "omasnap", "0"],
                    env={**os.environ, "NC_STORE": str(store)},
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(run.returncode, 0, (case, run.stderr, run.stdout))
                reply = json.loads(run.stdout)
                self.assertEqual(original.read_bytes(), b"newer original")
                if case == "cancel":
                    self.assertFalse(session.exists())
                    self.assertIs(reply.get("saved"), False)
                else:
                    path = Path(reply["kept"])
                    self.assertTrue(path.exists() and store in path.parents, reply)
                    if case == "conflict":
                        self.assertEqual(path.read_bytes(), b"edited bytes")
                    if case == "changed-input":
                        self.assertEqual(path.read_bytes(), b"edited in place")
                    if case == "unexpected-file":
                        self.assertEqual((path / "notes").read_text(), "user data")


if __name__ == "__main__":
    unittest.main()
