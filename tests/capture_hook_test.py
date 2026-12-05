"""Exercise Omasnap's detached notification boundary with private captures."""

import hashlib
import html
import hmac
import json
import os
from pathlib import Path
import platform
import secrets
import shutil
import stat
import subprocess
import tempfile
import unittest
import urllib.parse

from edit_session_test import finish, prepare_session, rgb_png
from favicon_test import png

ROOT = Path(__file__).resolve().parents[1]
HELPER = "foamy-notification-center-helper"


class CaptureHookTest(unittest.TestCase):
    def test_saved_copy_and_custom_notifications(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            bin_dir = home / "plugin/bin"
            hook = bin_dir / "capture-hook/omarchy-notification-send"
            hook.parent.mkdir(parents=True)
            shutil.copy2(ROOT / "bin/capture-hook/omarchy-notification-send", hook)
            arch = platform.machine()
            helper = bin_dir / arch / HELPER
            helper.parent.mkdir()
            helper.symlink_to(os.getenv("FOAMY_CAPTURE_TEST_HELPER", ROOT / "bin" / arch / HELPER))
            commands = home / "commands"
            commands.mkdir()
            sender = commands / "omarchy-notification-send"
            sender.write_text(
                "#!/usr/bin/python3\n"
                "import json, os, pathlib, sys\n"
                "root = pathlib.Path(os.environ['HOME'])\n"
                "ledger = root / 'state' / 'capture.receipts'\n"
                "data = [sys.argv[1:], ledger.read_text() if ledger.exists() else '', "
                "os.environ.get('FOAMY_CAPTURE_TAG'), os.environ['OMASNAP_SCREENSHOT_DIR'], "
                "os.environ['PATH']]\n"
                "(root / 'forwarded').write_text(json.dumps(data))\n"
            )
            sender.chmod(0o700)
            output = home / "Pictures and shots"
            output.mkdir(mode=0o700)
            stage = output / f".foamy-capture-{secrets.token_hex(32)}"
            state = home / "state"
            state.mkdir(mode=0o700)
            key = secrets.token_bytes(32)
            key_file = state / "capture.key"
            key_file.write_bytes(key)
            key_file.chmod(0o600)
            identity = output.stat()
            message = f"{identity.st_dev} {identity.st_ino} ".encode() + bytes(stage)
            tag = hmac.new(key, message, "sha256").hexdigest()
            normal_path = f"{commands}:/usr/bin"
            env = {
                "HOME": tmp,
                "NC_STORE": str(state),
                "PATH": f"{hook.parent}:{normal_path}",
                "FOAMY_CAPTURE_PATH": normal_path,
                "FOAMY_CAPTURE_TAG": tag,
                "FOAMY_CAPTURE_OUTPUT": str(output),
                "OMASNAP_SCREENSHOT_DIR": str(stage),
            }
            header = ["-g", "", "--app-name", "omasnap", "-t", "7000", "Skjermbilde lagret"]
            actions = ["--action", "Åpne", "xdg-open", "--action", "Rediger", "/usr/bin/omasnap", "--recent", "abc"]

            def send(args):
                subprocess.run([hook, *args], env=env, timeout=15, check=True)
                forwarded, ledger, credential, directory, path = json.loads((home / "forwarded").read_text())
                self.assertIsNone(credential)
                self.assertEqual(directory, str(output))
                self.assertEqual(path, normal_path)
                return forwarded, ledger

            copy = [*header[:5], "4500", "Kopiert"]
            self.assertEqual(send(copy), (copy, ""))
            self.assertFalse(stage.exists(), "Copy must not create an export")
            custom = str(home / "custom.png")
            manual = [*header, "--image", custom, *actions, "--with", custom]
            self.assertEqual(send(manual), (manual, ""))
            self.assertFalse(stage.exists())
            stage.mkdir(mode=0o700)
            file = stage / "browser & editor.png"
            data = png()
            file.write_bytes(data)
            occupied = output / file.name
            occupied.write_bytes(b"previous capture")
            public = str(output / "browser & editor-2.png")
            payload = [*header, "10 × 20 · 22 B", "--image", str(file), *actions, "--with", str(file)]
            forwarded, ledger = send(payload)
            self.assertEqual(forwarded, [public if arg == str(file) else arg for arg in payload])
            self.assertEqual(Path(public).read_bytes(), data)
            self.assertEqual(occupied.read_bytes(), b"previous capture")
            self.assertIn(hashlib.sha256(data).hexdigest(), ledger, "receipt must exist when the sender runs")
            self.assertFalse(stage.exists())

            # The real hook issued the receipt. A damaged Save leaves it usable,
            # and each successful Save renews it for the next editor session.
            original = Path(public)
            for index, edited in enumerate((png(2, 2), rgb_png(2, 2, 9), rgb_png(3, 1, 9))):
                accepted = original.read_bytes()
                image, render = prepare_session(state, original, edited, f"123-{index}")
                result = finish(state, image)
                if index == 0 or shutil.which("magick") is None:
                    self.assertEqual(original.read_bytes(), accepted, "unvalidated export replaced the screenshot")
                    self.assertEqual(result.get("kept"), str(render), result)
                    self.assertEqual(render.read_bytes(), edited)
                else:
                    self.assertTrue(result.get("saved"), result)
                    self.assertIs(result["receiptWarning"], False)
                    self.assertEqual(original.read_bytes(), edited)
                    self.assertEqual(Path(result["previous"]).read_bytes(), accepted)
                    self.assertEqual(Path(result["kept"]).read_bytes(), edited)

    def test_interrupted_hook_reports_only_the_matching_capture_without_actions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hook = root / "bin/capture-hook/omarchy-notification-send"
            hook.parent.mkdir(parents=True)
            shutil.copy2(ROOT / "bin/capture-hook/omarchy-notification-send", hook)
            helper = root / "bin" / platform.machine() / HELPER
            helper.parent.mkdir()
            helper.write_text(
                "#!/usr/bin/python3\n"
                "import os, pathlib, sys\n"
                "p = pathlib.Path(sys.argv[2])\n"
                "m = p.stat()\n"
                "print(f'{m.st_dev}:{m.st_ino} 2', flush=True)\n"
                "public = p.parent.parent / 'shot-2.png'\n"
                "if os.environ['PHASE'] != 'before': p.rename(public)\n"
                "if os.environ['PHASE'] == 'linked': os.link(public, p)\n"
                "if os.environ['PHASE'] == 'anchored':\n"
                "    public.rename(p.parent / f'.foamy-saved-{m.st_dev}-{m.st_ino}.png')\n"
                "    p.write_bytes(b'new capture')\n"
                "if os.environ['PHASE'] == 'substituted':\n"
                "    public.rename(p.parent / 'retained.png')\n"
                "    public.symlink_to(p.parent / 'retained.png')\n"
                "sys.exit(124)\n"
            )
            helper.chmod(0o700)
            commands = root / "commands"
            commands.mkdir()
            sender = commands / "omarchy-notification-send"
            sender.write_text("#!/usr/bin/python3\nimport json, sys\nprint(json.dumps(sys.argv[1:]))\n")
            sender.chmod(0o700)
            for phase in ("before", "after", "substituted", "anchored", "linked"):
                with self.subTest(phase=phase):
                    output = root / f"{phase} <&>"
                    stage = output / ".foamy-capture-fixture"
                    stage.mkdir(parents=True, mode=0o700)
                    source = stage / "shot.png"
                    source.write_bytes(b"fixture capture")
                    occupied = output / "shot.png"
                    occupied.write_bytes(b"other capture")
                    public = output / "shot-2.png"
                    args = ["-g", "G", "--app-name", "omasnap", "-t", "7000", "Saved"]
                    args += ["--image", str(source), "--action", "Open", "xdg-open", "--action", "Edit", "omasnap"]
                    args += ["--with", str(source)]
                    env = {
                        "HOME": tmp,
                        "PATH": "/usr/bin",
                        "FOAMY_CAPTURE_PATH": str(commands),
                        "FOAMY_CAPTURE_TAG": "fixture",
                        "FOAMY_CAPTURE_OUTPUT": str(output),
                        "OMASNAP_SCREENSHOT_DIR": str(stage),
                        "PHASE": phase,
                    }
                    result = subprocess.run(
                        [hook, *args], env=env, text=True, capture_output=True, timeout=15, check=True
                    )
                    forwarded = json.loads(result.stdout)
                    recovery = (
                        next(stage.glob(".foamy-saved-*.png"))
                        if phase == "anchored"
                        else {"before": source, "after": public, "linked": public, "substituted": output}[phase]
                    )
                    self.assertEqual(
                        forwarded,
                        [
                            *args[:6],
                            "Screenshot publication interrupted",
                            html.escape(
                                str(recovery) + ("\n" + str(source) if phase == "anchored" else ""), quote=False
                            ),
                        ],
                    )
                    retained = stage / "retained.png" if phase == "substituted" else recovery
                    self.assertEqual(retained.read_bytes(), b"fixture capture")
                    self.assertEqual(occupied.read_bytes(), b"other capture")


def tagged_capture(home, output_name="Pictures"):
    """A hook, a recording sender and a tagged capture as `capture` sets them up."""
    bin_dir = home / "plugin/bin"
    hook = bin_dir / "capture-hook/omarchy-notification-send"
    hook.parent.mkdir(parents=True)
    shutil.copy2(ROOT / "bin/capture-hook/omarchy-notification-send", hook)
    arch = platform.machine()
    (bin_dir / arch).mkdir()
    (bin_dir / arch / HELPER).symlink_to(os.getenv("FOAMY_CAPTURE_TEST_HELPER", ROOT / "bin" / arch / HELPER))
    commands = home / "commands"
    commands.mkdir()
    sender = commands / "omarchy-notification-send"
    # Records what an action launched from the toast would inherit.
    sender.write_text(
        "#!/usr/bin/python3\n"
        "import json, os, pathlib, sys\n"
        "mask = os.umask(0)\n"
        "data = [sys.argv[1:], mask, sorted(k for k in os.environ if k.startswith('FOAMY_CAPTURE'))]\n"
        "(pathlib.Path(os.environ['HOME']) / 'forwarded').write_text(json.dumps(data))\n"
    )
    sender.chmod(0o700)
    output = home / output_name
    output.mkdir(mode=0o755)
    stage = output / f".foamy-capture-{secrets.token_hex(32)}"
    state = home / "state"
    state.mkdir(mode=0o700)
    key = secrets.token_bytes(32)
    (state / "capture.key").write_bytes(key)
    (state / "capture.key").chmod(0o600)
    identity = output.stat()
    message = f"{identity.st_dev} {identity.st_ino} ".encode() + bytes(stage)
    env = {
        "HOME": str(home),
        "NC_STORE": str(state),
        "PATH": f"{hook.parent}:/usr/bin",
        "FOAMY_CAPTURE_PATH": f"{commands}:/usr/bin",
        "FOAMY_CAPTURE_TAG": hmac.new(key, message, "sha256").hexdigest(),
        "FOAMY_CAPTURE_OUTPUT": str(output),
        "FOAMY_CAPTURE_UMASK": "0022",
        "OMASNAP_SCREENSHOT_DIR": str(stage),
    }
    return hook, env, output, stage, state


def run_hook(hook, env, args, home):
    # Omasnap runs with the helper's private umask; the hook gets it too.
    subprocess.run([hook, *args], env=env, timeout=15, check=True, preexec_fn=lambda: os.umask(0o077))
    return json.loads((home / "forwarded").read_text())


class CaptureHookUmaskTest(unittest.TestCase):
    def test_the_sender_and_its_actions_get_the_initiating_umask(self):
        header = ["-g", "", "--app-name", "omasnap", "-t", "4500", "Copied"]
        for given, expected in (("0022", 0o022), ("0027", 0o027), ("22", 0o077), ("0022;x", 0o077), (None, 0o077)):
            with self.subTest(given=given), tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp)
                hook, env, *_ = tagged_capture(home)
                if given is None:
                    del env["FOAMY_CAPTURE_UMASK"]
                else:
                    env["FOAMY_CAPTURE_UMASK"] = given
                forwarded, mask, leaked = run_hook(hook, env, header, home)
                self.assertEqual(forwarded, header)
                self.assertEqual(mask, expected)
                self.assertEqual(leaked, [], "capture settings must not reach the sender")


class CaptureHookLayoutTest(unittest.TestCase):
    """Another Omasnap may announce a Save differently. Its export must still
    reach the public directory, and no toast may present the hidden path."""

    def layouts(self, path):
        url = "file://" + urllib.parse.quote(str(path))
        header = ["-g", "", "--app-name", "omasnap", "-t", "7000", "Skjermbilde lagret"]
        return {
            # Omasnap without --notify: click the toast to edit.
            "no actions": [
                "-g",
                "",
                "--app-name",
                "omasnap",
                "-t",
                "4500",
                "Saved",
                "Click to edit",
                "--image",
                str(path),
                "--exec",
                "/usr/bin/omasnap",
                url,
            ],
            "new option": [
                *header,
                "--category",
                "screenshot",
                "--image",
                str(path),
                "--action",
                "Åpne",
                "xdg-open",
                "--action",
                "Rediger",
                "/usr/bin/omasnap",
                "--with",
                str(path),
            ],
            "new action": [
                *header,
                "--image",
                str(path),
                "--action",
                "Åpne",
                "xdg-open",
                "--action",
                "Del",
                "share",
                "--action",
                "Rediger",
                "omasnap",
                "--with",
                str(path),
            ],
        }

    def test_interrupted_real_publication_reports_both_surviving_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            hook, env, output, stage, _ = tagged_capture(home, "Shots <&>")
            stage.mkdir(mode=0o700)
            path = stage / "shot.png"
            path.write_bytes(b"first capture")
            replacement = stage / "next"
            replacement.write_bytes(b"second capture")
            for n in range(1, 1001):
                (output / ("shot.png" if n == 1 else f"shot-{n}.png")).touch()
            # Deliver the next export after the real helper has reported the
            # collision, before the detached hook reads its final status.
            helper = hook.parents[1] / platform.machine() / HELPER
            helper.rename(helper.with_name("real-helper"))
            helper.write_text(
                '#!/bin/bash\n"${0%/*}/real-helper" "$@"\nstatus=$?\n'
                '/usr/bin/mv -T -- "${2%/*}/next" "$2" || exit 1\nexit "$status"\n'
            )
            helper.chmod(0o700)
            args = ["-g", "", "--app-name", "omasnap", "-t", "7000", "Saved", "--image", str(path)]
            forwarded, _, _ = run_hook(hook, env, args, home)
            self.assertEqual(forwarded[:-1], [*args[:6], "Screenshot publication interrupted"])
            kept = [Path(html.unescape(line)) for line in forwarded[-1].splitlines()]
            self.assertEqual(len(kept), 2)
            self.assertEqual(kept[1], path)
            self.assertEqual([item.read_bytes() for item in kept], [b"first capture", b"second capture"])

    def test_an_unknown_layout_publishes_its_export_without_actions(self):
        for name in self.layouts(Path("/x.png")):
            with self.subTest(layout=name), tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp)
                hook, env, output, stage, state = tagged_capture(home, "Shots <&> 2026")
                stage.mkdir(mode=0o700)
                export = stage / "shot & <one>.png"
                data = b"\x89PNG\r\n\x1a\n" + name.encode()
                export.write_bytes(data)
                export.chmod(0o600)
                (output / export.name).write_bytes(b"earlier capture")
                forwarded, mask, _ = run_hook(hook, env, self.layouts(export)[name], home)
                public = output / "shot & <one>-2.png"
                self.assertEqual(public.read_bytes(), data)
                self.assertEqual((output / export.name).read_bytes(), b"earlier capture")
                self.assertEqual(stat.S_IMODE(public.stat().st_mode), 0o600, "Omasnap's own file mode stays")
                self.assertFalse(stage.exists())
                self.assertEqual(
                    forwarded,
                    [
                        "-g",
                        "",
                        "--app-name",
                        "omasnap",
                        "-t",
                        "7000",
                        "Screenshot saved",
                        html.escape(str(public), quote=False),
                    ],
                )
                self.assertEqual(mask, 0o022)
                self.assertIn(hashlib.sha256(data).hexdigest(), (state / "capture.receipts").read_text())

    def test_an_export_named_only_indirectly_is_reported_unpublished(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            hook, env, output, stage, state = tagged_capture(home)
            stage.mkdir(mode=0o700)
            export = stage / "shot one.png"
            export.write_bytes(b"\x89PNG\r\n\x1a\nkept")
            nested = stage / "folder" / "custom.png"
            for args in (
                [
                    "-g",
                    "",
                    "--app-name",
                    "omasnap",
                    "-t",
                    "7000",
                    "Saved",
                    "--image",
                    "file://" + urllib.parse.quote(str(export)),
                ],
                [
                    "-g",
                    "",
                    "--app-name",
                    "omasnap",
                    "-t",
                    "7000",
                    "Saved",
                    "--image",
                    str(nested),
                    "--action",
                    "Open",
                    "xdg-open",
                    "--action",
                    "Edit",
                    "omasnap",
                    "--with",
                    str(nested),
                ],
                ["-g", "", "--app-name", "omasnap", "-t", "7000", "Saved", str(export), str(stage / "two.png")],
                ["-g", "", "--app-name", "omasnap", "-t", "7000", f"Saved to {export}"],
            ):
                with self.subTest(args=args):
                    forwarded, _, _ = run_hook(hook, env, args, home)
                    self.assertEqual(
                        forwarded,
                        [
                            "-g",
                            "",
                            "--app-name",
                            "omasnap",
                            "-t",
                            "7000",
                            "Screenshot publication interrupted",
                            html.escape(str(stage), quote=False),
                        ],
                    )
                    self.assertEqual(export.read_bytes(), b"\x89PNG\r\n\x1a\nkept")
                    self.assertEqual(sorted(p.name for p in output.iterdir()), [stage.name])
                    self.assertFalse((state / "capture.receipts").exists())

    def test_replacement_notices_follow_the_omarchy_language(self):
        for language, saved, interrupted in (
            ("nb\n", "Skjermbilde lagret", "Lagring av skjermbildet ble avbrutt"),
            ("nn_NO", "Skjermbilde lagret", "Lagring av skjermbildet ble avbrutt"),
            ("de", "Screenshot saved", "Screenshot publication interrupted"),
        ):
            with self.subTest(language=language), tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp)
                hook, env, output, stage, _ = tagged_capture(home)
                (home / "language").write_text(language)
                env["OMARCHY_LANGUAGE_FILE"] = str(home / "language")
                stage.mkdir(mode=0o700)
                export = stage / "shot.png"
                export.write_bytes(b"\x89PNG\r\n\x1a\nlanguage")
                header = ["-g", "", "--app-name", "omasnap", "-t", "7000"]
                forwarded, _, _ = run_hook(hook, env, [*header, "Lagret", f"file://{export}"], home)
                self.assertEqual(forwarded, [*header, interrupted, html.escape(str(stage), quote=False)])
                forwarded, _, _ = run_hook(hook, env, [*header, "Lagret", "--image", str(export)], home)
                self.assertEqual(forwarded, [*header, saved, str(output / "shot.png")])
