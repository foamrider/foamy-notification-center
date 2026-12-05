"""Lifetimes of the private files Open hands out, through the helper process."""

import fcntl
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

from favicon_test import helper_prefix


def run(store, *args, stdin=subprocess.DEVNULL):
    return subprocess.run(
        [*helper_prefix(), *args],
        env={**os.environ, "NC_STORE": str(store)},
        stdin=stdin,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )


class OpenCacheTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.store = self.root / "store"
        self.store.mkdir(mode=0o700)

    def snapshot(self, name, age):
        viewed = self.store / "viewed-images"
        viewed.mkdir(mode=0o700, exist_ok=True)
        path = viewed / name
        path.write_bytes(b"\x89PNG snapshot")
        os.utime(path, (time.time() - age, time.time() - age))
        path.chmod(0o400)
        return path

    def test_clear_and_prune_expire_only_old_center_snapshots(self):
        for command in (["clear"], ["prune"]):
            with self.subTest(command=command[0]):
                self.store = self.root / command[0]
                self.store.mkdir(mode=0o700)
                old = self.snapshot(hashlib.sha256(b"\x89PNG snapshot").hexdigest() + ".png", 120)
                changed = self.snapshot("a" * 64 + ".png", 120)
                new = self.snapshot("b" * 64 + ".png", 5)
                stray = self.snapshot("stray.png", 120)
                result = run(self.store, *command)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse(old.exists(), "an old snapshot outlived the clear or retention pass")
                self.assertTrue(changed.exists(), "a read-only replacement with different bytes was deleted")
                self.assertTrue(new.exists(), "a snapshot was removed inside its grace period")
                self.assertTrue(stray.exists(), "an entry Center did not make was removed")

    def test_launcher_hold_locks_its_session_record_after_the_helper_exits(self):
        session = self.store / "opened-images" / "12-34"
        session.mkdir(parents=True, mode=0o700)
        image = session / "input.png"
        image.write_bytes(b"private")
        record = session / "edit.json"
        record.write_text("{}")
        foreign = self.root / "other.json"
        foreign.write_text("{}")
        with open(foreign, "rb") as other:
            self.assertNotEqual(run(self.store, "hold-edit", image, stdin=other).returncode, 0)
        with open(record, "rb") as held:
            self.assertNotEqual(run(self.store, "hold-edit", foreign, stdin=held).returncode, 0)
            result = run(self.store, "hold-edit", image, stdin=held)
            self.assertEqual(result.returncode, 0, result.stderr)
            with open(record, "rb") as probe:
                with self.assertRaises(BlockingIOError, msg="the launcher's descriptor lost its lock"):
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with open(record, "rb") as second:
                    self.assertNotEqual(
                        run(self.store, "hold-edit", image, stdin=second).returncode,
                        0,
                        "a second launcher took a held session",
                    )
        with open(record, "rb") as probe:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)


if __name__ == "__main__":
    unittest.main()
