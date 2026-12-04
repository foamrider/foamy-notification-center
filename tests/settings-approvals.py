"""The settings section for Foamy Notifications' always-allowed commands
(SettingsPane.qml): shown only for a Foamy that states its approval gate,
remove only, with its loading, unreadable (Foamy allows none), failed (this
page could not read the list), empty and error states, each said once and
Foamy's messages translated. Foamy's built-in commands are marked and can be
removed like the user's. The commands read left to right in every language.
Captures the section with the built-in commands and the user's (one with
characters outside ASCII, shown as codes) at the narrowest width, dark and light, English and Norwegian. Offscreen; the host shell is
hostenv.root() (the installed 4.5 unless OMARCHY_TEST_ROOT / FOAMY_HOST_45 pick another)."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

KIT = Path(os.environ.get("FOAMY_KIT", Path.home() / "GitHub/Personal/foamy-kit"))
sys.path.insert(0, str(KIT / "preview"))
import hostenv  # noqa: E402  (foamy-kit's preview/hostenv.py)

source = Path(__file__).resolve().parents[1]
host = str(hostenv.root())
base = Path(tempfile.mkdtemp(prefix="foamy-center-approvals-"))
app = base / "app"
app.mkdir()
for name in ["Commons", "Ui"]:
    (app / name).symlink_to(host + "/shell/" + name)
(app / "plugin").symlink_to(source)
(base / "runtime").mkdir(mode=0o700)
language = base / "language"
language.write_text("en")
# What Foamy's approvedCommands IPC sends: each argv with the escaped text its
# prompt shows (one quoted argument per line, each after a left-to-right mark).
# Foamy's three built-in commands (its native/src/approvals.rs PRESETS), then the user's.
presets = [
    ["omarchy-menu-keybindings"],
    ["omarchy-shell", "shell", "toggle", "omarchy.network"],
    ["omarchy", "menu", "summon", "setup.default.agent"],
]
commands = [
    ["omarchy-shell", "-q", "foamy.zendesk", "show", "4821"],
    ["sh", "-c", "notify-send \"done\" && xdg-open '/home/åse/Bilder/rapport.pdf'", "rapport\u202efdp.exe"],
]


def shown(arg):
    """One argument as Foamy's prompt shows it (NotificationLogic.commandDisplay):
    only the visible printable ASCII characters as themselves, a space as
    \\u{20}, a run of spaces as one escape with its count, every other
    character as its code."""
    quoted, i = "", 0
    while i < len(arg):
        ch = arg[i]
        run = len(arg[i:]) - len(arg[i:].lstrip(" "))
        if run > 1:
            quoted += "\\u{20\u00d7%d}" % run
            i += run
            continue
        if ch == " ":
            quoted += "\\u{20}"
        elif ch in '\\"':
            quoted += "\\" + ch
        elif " " <= ch <= "~":
            quoted += ch
        else:
            quoted += "\\u{%X}" % ord(ch)
        i += 1
    return '\u200e"' + quoted + '"'


def listed(argvs, built_in):
    return [{"argv": argv, "display": "\n".join(shown(arg) for arg in argv), "builtIn": built_in} for argv in argvs]


approvals = {"state": "ready", "commands": listed(presets, True) + listed(commands, False)}
# The captures: the built-in commands and the user's, one with characters outside ASCII.
pictured = {"state": "ready", "commands": listed(presets, True) + listed(commands, False)}
(app / "shell.qml").write_text(
    """import QtQuick
import QtTest
import Quickshell
import Quickshell.Io
import qs.Commons as Commons
import "plugin" as Plugin
import "plugin/kit" as Kit
ShellRoot {
 FileView { id: choice; path: LANGUAGE_FILE }
 FloatingWindow {
  id: window
  visible: true; implicitWidth: 460; implicitHeight: 1600
  color: Kit.FoamyPalette.background
  // The settings page's surface, so a capture shows the section as it looks.
  Rectangle {
   id: page; x: 10; y: 10; width: pane.width + 20; height: pane.implicitHeight + 20
   color: Kit.FoamyPalette.background
   Plugin.SettingsPane {
    id: pane; width: 360; x: 10; y: 10
    property var removed: []
    settings: ({ keepDays: 30, maxItems: 1000 })
    popupSettings: ({})
    approvalsAvailable: true
    onRemoveApproval: function(argv) { removed.push(JSON.stringify(argv)) }
   }
  }
  Timer { interval: 300; running: true; onTriggered: test.ready = true }
  TestCase {
   id: test; property bool ready: false; when: ready; name: "ApprovalSettings"
   readonly property var ready_list: APPROVALS
   readonly property var pictured: PICTURED
   readonly property int presets: PRESET_COUNT
   // QtTest's own messages do not reach the qs log; these lines do.
   function check(ok, what) {
    try { verify(ok, what) } catch (error) { console.log("APPROVAL_SETTINGS FAIL " + what); throw error }
   }
   function same(actual, expected, what) {
    try { compare(actual, expected, what) } catch (error) {
     console.log("APPROVAL_SETTINGS FAIL " + what + ": " + JSON.stringify(actual) + " instead of " + JSON.stringify(expected))
     throw error
    }
   }
   function section() { return findChild(pane, "approved-commands") }
   function status() { return findChild(pane, "approved-commands-status") }
   function capture(name) {
    var done = false
    page.grabToImage(function(result) { result.saveToFile(Qt.resolvedUrl(name + ".png").toString().replace("file://", "")); done = true })
    tryVerify(function() { return done }, 5000, "captured " + name)
   }
   function test_hidden_without_foamy_approval_gate() {
    pane.approvalsAvailable = false
    check(!section().visible, "the section is hidden for a Foamy without commandApproval")
    pane.approvalsAvailable = true
    check(section().visible, "the section shows for a Foamy with commandApproval")
   }
   function test_states_say_what_the_list_is() {
    pane.approvals = { state: "loading", commands: [] }
    same(status().text, "Reading the always-allowed commands…", "loading")
    pane.approvals = { state: "unreadable", commands: [{ argv: ["p"], display: "p" }] }
    same(status().text, "The list of always-allowed commands could not be read, so none are allowed.", "unreadable")
    same(findChild(pane, "approved-command-0"), null, "an unreadable list shows no commands")
    same(status().Accessible.role, Accessible.AlertMessage, "an unreadable list is announced as an error")
    check(!findChild(pane, "approved-commands-error").visible, "no message from Foamy, no extra line")
    // Foamy's own word for the same thing is not said again below it.
    pane.approvals = { state: "unreadable", error: "Cannot read the always-allowed commands; none are allowed", commands: [] }
    waitForRendering(pane)
    check(!findChild(pane, "approved-commands-error").visible, "an unreadable list is said once")
    // This page could not read the list: not the same as Foamy allowing none.
    pane.approvals = { state: "failed", commands: [] }
    same(status().text, "Couldn't get the always-allowed commands from Foamy Notifications.", "failed")
    same(status().Accessible.role, Accessible.AlertMessage, "a failed read is announced as an error")
    same(findChild(pane, "approved-command-0"), null, "a failed read shows no commands")
    // A message about a list Foamy still holds shows below it.
    pane.approvals = { state: "ready", error: "The always-allowed commands are full", commands: ready_list.commands }
    waitForRendering(pane)
    check(findChild(pane, "approved-commands-error").visible, "Foamy's message shows")
    same(findChild(findChild(pane, "approved-commands-error"), "settingsErrorText").text, "The always-allowed commands are full", "Foamy's message")
    pane.approvals = { state: "ready", commands: [] }
    same(status().text, "No commands are always allowed", "empty")
    pane.approvals = ready_list
    check(!status().visible, "a list with commands needs no status line")
    pane.approvalsError = "Couldn't remove the command. Try again."
    check(status().visible, "a failed removal shows")
    same(status().text, "Couldn't remove the command. Try again.", "the removal error")
    same(status().Accessible.role, Accessible.AlertMessage, "a failed removal is announced as an error")
    pane.approvalsError = ""
   }
   function test_remove_sends_the_exact_argv() {
    pane.approvals = ready_list
    waitForRendering(pane)
    same(findChild(pane, "approved-command-0").text, ready_list.commands[0].display, "the command as Foamy shows it")
    mouseClick(findChild(pane, "approved-command-remove-" + (presets + 1)))
    same(pane.removed, [JSON.stringify(ready_list.commands[presets + 1].argv)], "the remove button sends that command's argv")
    // The text and its button stay inside the section, also at the narrowest width.
    pane.width = 280
    waitForRendering(pane)
    for (var i = 0; i < ready_list.commands.length; i++) {
     var text = findChild(pane, "approved-command-" + i), remove = findChild(pane, "approved-command-remove-" + i)
     check(text.mapToItem(pane, text.width, 0).x <= remove.mapToItem(pane, 0, 0).x + 0.5, "command " + i + " stays clear of its button")
     check(remove.mapToItem(pane, remove.width, 0).x <= pane.width + 0.5, "remove button " + i + " stays on the page")
    }
    pane.width = 360
   }
   function test_built_in_commands_are_marked_and_removable() {
    pane.approvals = ready_list
    waitForRendering(pane)
    for (var i = 0; i < ready_list.commands.length; i++) {
     var mark = findChild(pane, "approved-command-built-in-" + i), text = findChild(pane, "approved-command-" + i)
     same(mark.visible, i < presets, "command " + i + " is marked built in only when Foamy says so")
     same(mark.text, "Built in", "the mark")
     same(text.text, ready_list.commands[i].display, "command " + i + " as Foamy shows it")
     same(text.Accessible.name, (i < presets ? "Built in: " : "") + ready_list.commands[i].display, "command " + i + " read aloud")
     if (i < presets)
      check(mark.mapToItem(pane, 0, mark.height).y <= text.mapToItem(pane, 0, 0).y + 0.5, "the mark stays above command " + i)
    }
    mouseClick(findChild(pane, "approved-command-remove-0"))
    same(pane.removed, [JSON.stringify(ready_list.commands[0].argv)], "a built-in command is removed by its argv like any other")
   }
   function test_zz_captures() {
    pane.approvals = pictured
    pane.width = 280
    waitForRendering(pane)
    capture("approvals-dark-en-narrow")
    choice.setText("no")
    tryCompare(Kit.FoamyI18n, "language", "no", 10000)
    tryVerify(function() { return section().title === "Alltid tillatte kommandoer" }, 5000, "Norwegian title")
    same(findChild(pane, "approved-command-built-in-0").text, "Innebygd", "the mark in Norwegian")
    waitForRendering(pane)
    capture("approvals-dark-no-narrow")
    Commons.Color.background = "#eff1f5"; Commons.Color.foreground = "#4c4f69"; Commons.Color.accent = "#1e66f5"
    Commons.Color.popups.background = "#eff1f5"; Commons.Color.popups.text = "#4c4f69"
    waitForRendering(pane)
    capture("approvals-light-no-narrow")
    // Foamy's messages and this page's own read in Norwegian.
    pane.approvals = { state: "ready", error: "The always-allowed commands are full", commands: ready_list.commands }
    waitForRendering(pane)
    same(findChild(findChild(pane, "approved-commands-error"), "settingsErrorText").text, "Listen over alltid tillatte kommandoer er full", "Foamy's message in Norwegian")
    pane.approvals = { state: "failed", commands: [] }
    same(status().text, "Fikk ikke hentet de alltid tillatte kommandoene fra Foamy Notifications.", "failed in Norwegian")
    pane.approvals = pictured
    choice.setText("en")
    tryCompare(Kit.FoamyI18n, "language", "en", 10000)
    tryVerify(function() { return section().title === "Always-allowed commands" }, 5000, "English title")
    waitForRendering(pane)
    capture("approvals-light-en-narrow")
   }
   function cleanup() { pane.removed = []; wait(50) }
   onCompletedChanged: if (completed) console.log("APPROVAL_SETTINGS", qtest_results.passCount, "passed", qtest_results.failCount, "failed")
  }
 }
}
""".replace("LANGUAGE_FILE", json.dumps(str(language)))
    .replace("APPROVALS", json.dumps(approvals))
    .replace("PICTURED", json.dumps(pictured))
    .replace("PRESET_COUNT", str(len(presets)))
)
home = base / "home"
home.mkdir()
env = dict(
    os.environ,
    HOME=str(home),
    XDG_CONFIG_HOME=str(home / ".config"),
    XDG_STATE_HOME=str(home / ".local/state"),
    XDG_RUNTIME_DIR=str(base / "runtime"),
    OMARCHY_LANGUAGE_FILE=str(language),
    QT_QPA_PLATFORM="offscreen",
    QT_QPA_PLATFORMTHEME="generic",
    QT_QUICK_BACKEND="software",
)
for key in ["WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"]:
    env.pop(key, None)
hostenv.isolate(env, base)
env.update(hostenv.make(base, app, env=env))
log = base / "qs.log"
with (
    log.open("w") as out,
    hostenv.ProcessGroup(
        ["quickshell", "-p", str(app), "--no-color"], env=env, stdout=out, stderr=subprocess.STDOUT
    ) as shell,
):
    status = shell.wait(60)
output = log.read_text()
hostenv.check(env, output, *hostenv.calls(base))
print("\n".join(line for line in output.splitlines() if "APPROVAL_SETTINGS" in line or "Error" in line))
# Five test functions plus QtTest's own count: a function that stops running fails here.
assert status == 0 and "APPROVAL_SETTINGS 6 passed 0 failed" in output, (
    f"{output}\nsettings-approvals failed; log in {base}"
)
for unexpected in ["TypeError", "ReferenceError", "Binding loop", "Unable to assign"]:
    assert not any(unexpected in line for line in output.splitlines()), unexpected
captures = sorted(app.glob("approvals-*.png"))
assert len(captures) == 4, captures
# Keep only the captures, the evidence of the run.
kept = base.parent / (base.name + "-captures")
kept.mkdir()
for capture in captures:
    shutil.copy(capture, kept / capture.name)
shutil.rmtree(base)
print("Captures:", kept)
