"""A row action belongs to the panel visit that started it. Omarchy builds a
bar, and so a panel, per monitor, and all of them share one Service. Loads
the real Service and two real Panels (two monitors) offscreen, with a model
of Foamy Notifications that approves commands and answers each action only
when the test opens its gate:

- a delayed live button success and a delayed default action success close
  only the visit that started them: not the same panel opened again and not
  the other monitor's panel;
- header and screenshot errors survive another visit's actions and end with their own visit;
- a delayed answer from a Foamy that was replaced meanwhile closes nothing,
  says nothing and does not block the next action;
- a delayed screenshot opener success still removes the opened row from the
  archive after its visit has ended, and closes no panel.

  python3 tests/action-visits.py

Runs through foamy-kit's preview/harness.py (isolated HOME, private bus, no
host commands, offscreen screen) on each configured Omarchy host."""

import json
import os
import sys
import time
from pathlib import Path

from favicon_test import png

KIT = Path(os.environ.get("FOAMY_KIT", Path.home() / "GitHub/Personal/foamy-kit"))
sys.path.insert(0, str(KIT / "preview"))
import harness  # noqa: E402  (foamy-kit's preview/harness.py)

PLUGIN = Path(__file__).resolve().parents[1]
# Test functions in SHELL; QtTest's pass count also includes its initTestCase.
CASES = 7

SHELL = r"""pragma ComponentBehavior: Bound
import QtQuick
import QtTest
import Quickshell
import Quickshell.Io
import qs.Commons as Commons
import "harness"
import "plugin" as Plugin

ShellRoot {
  id: root
  // What the model of Foamy answers, and what it was asked.
  property string pressReply: "invoked"
  property string defaultReply: "invoked"
  property var presses: []
  property var defaults: []
  QtObject {
    id: registry
    property var installedPlugins: ({"foamy.notifications": {id: "foamy.notifications"}})
  }
  // Foamy Notifications with its approval gate (Service.qml resolveSource).
  // A plain IpcHandler: the center reaches it through omarchy-shell, whose
  // test double holds each action until the test opens its gate.
  IpcHandler {
    target: "foamy.notifications"
    function storeInfo(): string {
      var path = Quickshell.env("HOME") + "/.local/state/omarchy/notifications/"
      return JSON.stringify({layout: "foamy-files", version: 2, ready: true, commandApproval: true, state: path + "state.json",
                             popups: path + "popups", history: path + "history", handled: path + "handled"})
    }
    function ping(): string { return "ok" }
    function preferences(): string { return "" }
    function approvedCommands(): string { return JSON.stringify({state: "ready", error: "", commands: []}) }
    function centerActions(): string {
      var actions = {}
      store.entries.forEach(function(entry) {
        if (/^[0-9]+-[0-9]+$/.test(entry.key) && !entry.fileAction)
          actions[entry.key] = ["Reply"]
      })
      return JSON.stringify(actions)
    }
    function invokeCenterActionWithApproval(key: string, index: string): string {
      root.presses = root.presses.concat([key + "/" + index])
      return root.pressReply
    }
    function invokeDefaultWithApproval(key: string): string {
      root.defaults = root.defaults.concat([key])
      return root.defaultReply
    }
  }
  // The stock daemon's silencing calls the center reads at start.
  IpcHandler {
    target: "notifications"
    function snoozes(): string { return "{}" }
    function isDnd(): string { return "off" }
  }
  Plugin.Service { id: store }
  // The archived keys as a fresh helper `list` reads them.
  property var stored: null
  Process {
    id: reader
    command: store.storeCommand(["list", "100", ""])
    environment: store.storeEnvironment
    stdout: StdioCollector { onStreamFinished: root.stored = JSON.parse(text).map(function(row) { return row.key }) }
  }
  // Opens one gate: the omarchy-shell or omasnap double waiting on it goes on.
  Process { id: gate }

  component Bar: QtObject {
    property string position: "top"
    property var pluginRegistry: registry
    property int barSize: 34
    property string fontFamily: "sans-serif"
    property color barForeground: Commons.Color.foreground
    property color urgent: Commons.Color.urgent
    property bool vertical: false
    property bool hideLabels: false
    property bool foregroundAnimationEnabled: false
    property var activePopout: false
    function showTooltip(owner, text) {}
    function hideTooltip(owner) {}
    function requestPopout(key) { activePopout = key }
    function releasePopout(key) { if (activePopout === key) activePopout = false }
  }
  Bar { id: barA }
  Bar { id: barB }
  FloatingWindow {
    implicitWidth: 1280
    implicitHeight: 800
    color: "black"
    ScreenSim { id: simA; thickness: 34 }
    Plugin.Panel { id: panelA; parent: simA.anchor; width: simA.anchor.width; height: simA.anchor.height; bar: barA; settings: ({}) }
  }
  FloatingWindow {
    id: window
    implicitWidth: 1280
    implicitHeight: 800
    color: "black"
    ScreenSim { id: simB; thickness: 34 }
    Plugin.Panel { id: panelB; parent: simB.anchor; width: simB.anchor.width; height: simB.anchor.height; bar: barB; settings: ({}) }
    property bool ready: false
    Timer { interval: 500; running: true; onTriggered: window.ready = true }

    TestCase {
      name: "ActionVisits"
      when: window.ready
      // A hang guard for steps that wait on processes, not a speed limit.
      readonly property int roundTrip: 20000
      function check(ok, what) {
        if (!ok)
          console.log("ACTION_VISITS FAIL " + what + " " + describe())
        verify(ok, what)
      }
      function waitUntil(condition, what) {
        var deadline = Date.now() + roundTrip
        while (!condition() && Date.now() < deadline)
          wait(20)
        check(condition(), what)
      }
      function open(panel) {
        panel.open()
        waitUntil(function() { return panel.opened && panel.view !== null }, "the panel opens")
      }
      function close(panel) {
        panel.close()
        waitUntil(function() { return !panel.opened }, "the panel closes")
      }
      // Ends a visit and starts a new one on the same panel.
      function reopen(panel) {
        var old = panel.actionVisit
        close(panel)
        open(panel)
        check(panel.actionVisit !== old, "reopening starts a new visit")
      }
      function release(name) {
        gate.command = ["touch", Quickshell.env("HOME") + "/gate-" + name]
        gate.running = true
        waitUntil(function() { return !gate.running }, "the gate opened")
      }
      // The action ended: its answer was handled (and any close or error was
      // applied in the same call), then a queued marker proves the panels'
      // own reactions ran too.
      function settled() {
        waitUntil(function() { return store.rowAction === null }, "the action ended")
        var done = false
        Qt.callLater(function() { done = true })
        waitUntil(function() { return done }, "queued reactions ran")
        wait(100)
      }
      function headerError(panel) {
        var line = findChild(panel.view, "notificationError")
        return line && line.visible ? line.text : ""
      }
      function describe() {
        return JSON.stringify(store.entries.map(function(entry) { return [entry.key, entry.fileAction || ""] })) + " " + JSON.stringify(store.liveActions)
      }
      function message() {
        var rows = store.entries.filter(function(entry) { return !entry.fileAction })
        check(rows.length === 1, "one plain notification is listed")
        return rows[0]
      }
      function initTestCase() {
        waitUntil(function() { return store.foamyApproves && store.entries.length === 2 }, "the Foamy source and both rows load")
        // Foamy lists buttons for rows it has; the rows arrived after its first answer.
        store.refreshLiveActions()
        waitUntil(function() { return (store.liveActions[message().key] || []).length === 1 }, "the button is listed")
      }
      function cleanup() {
        root.pressReply = "invoked"
        root.defaultReply = "invoked"
        if (panelA.opened) close(panelA)
        if (panelB.opened) close(panelB)
      }

      function test_1_delayed_button_success_closes_only_its_visit() {
        open(panelA); open(panelB)
        var row = message()
        panelA.pressAction(row, 0)
        check(store.pressingAction, "the press waits for Foamy")
        // The visit that pressed ends; a new visit and the other monitor's panel are open.
        reopen(panelA)
        release("invokeCenterActionWithApproval")
        settled()
        check(root.presses.length === 1, "Foamy ran the action once")
        check(panelA.opened, "the success leaves the reopened panel open")
        check(panelB.opened, "the success leaves the other monitor's panel open")
        check(headerError(panelA) === "" && headerError(panelB) === "", "no panel shows feedback")
        // A press in the present visit closes that visit, and only that panel.
        panelB.pressAction(row, 0)
        release("invokeCenterActionWithApproval")
        settled()
        waitUntil(function() { return !panelB.opened }, "the visit that pressed closes")
        check(panelA.opened, "the other monitor's panel stays open")
      }

      function test_2_delayed_default_success_closes_only_its_visit() {
        open(panelA); open(panelB)
        var row = message()
        panelB.activate(row)
        check(store.rowAction !== null && store.rowAction.phase === "asking", "the click asks Foamy")
        reopen(panelB)
        release("invokeDefaultWithApproval")
        settled()
        check(root.defaults.length === 1, "Foamy ran the default action once")
        check(panelA.opened && panelB.opened, "the success closes no panel of another visit")
        panelA.activate(row)
        release("invokeDefaultWithApproval")
        settled()
        waitUntil(function() { return !panelA.opened }, "the visit that clicked closes")
        check(panelB.opened, "the other monitor's panel stays open")
      }

      function test_3_error_shows_only_in_its_visit() {
        open(panelA); open(panelB)
        var row = message()
        root.pressReply = "busy"
        panelA.pressAction(row, 0)
        reopen(panelA)
        release("invokeCenterActionWithApproval")
        settled()
        check(store.focusError !== "", "the service has the error")
        check(headerError(panelA) === "" && headerError(panelB) === "", "no other visit shows the old error")
        panelB.pressAction(row, 0)
        release("invokeCenterActionWithApproval")
        settled()
        waitUntil(function() { return headerError(panelB) === "This notification is already being opened. Try again." }, "the visit that pressed shows its error")
        check(headerError(panelA) === "", "the other monitor's panel does not")
        check(panelA.opened && panelB.opened, "an error closes nothing")
      }

      function test_4_stale_answer_counts_for_nothing() {
        open(panelA); open(panelB)
        var row = message()
        var before = root.presses.length
        panelA.pressAction(row, 0)
        // Foamy is looked at again (it may have been replaced): the press is dropped.
        store.resolveSource()
        waitUntil(function() { return store.rowAction === null && store.foamyApproves && (store.liveActions[row.key] || []).length === 1 }, "the new Foamy is ready")
        release("invokeCenterActionWithApproval")
        waitUntil(function() { return root.presses.length === before + 1 }, "the old Foamy answered late")
        settled()
        check(panelA.opened && panelB.opened, "the late answer closes nothing")
        check(store.focusError === "" && headerError(panelA) === "" && headerError(panelB) === "", "the late answer says nothing")
        // The next press is not blocked by the dropped one.
        panelA.pressAction(row, 0)
        check(store.pressingAction, "the next press goes")
        release("invokeCenterActionWithApproval")
        settled()
        waitUntil(function() { return !panelA.opened }, "the next press closes its visit")
        check(panelB.opened, "and only its visit")
      }

      function test_5_feedback_survives_other_visit_data() {
        return [{ tag: "header", screenshot: false }, { tag: "screenshot card", screenshot: true }]
      }

      function test_5_feedback_survives_other_visit(data) {
        open(panelA); open(panelB)
        const row = message()
        const shot = store.entries.find(entry => entry.fileAction === "edit-screenshot")
        const busy = "This notification is already being opened. Try again."
        const expected = data.screenshot ? "Couldn’t edit the original. Showing the saved preview." : busy
        function feedback(panel) {
          let line = findChild(panel.view, "notificationError")
          if (data.screenshot) {
            const index = panel.rows.findIndex(item => item.entry && item.entry.key === shot.key)
            const card = index >= 0 && panel.list ? panel.list.itemAtIndex(index) : null
            line = card ? findChild(card, "notificationActionError") : null
          }
          if (!line) return null
          return line.visible ? line.text : ""
        }
        if (data.screenshot) {
          // Move only the fixture original. Edit now shows its saved preview.
          const file = Quickshell.env("HOME") + "/screenshot.png"
          gate.command = ["mv", file, file + ".away"]
          gate.running = true
          waitUntil(function() { return !gate.running }, "the original is unavailable")
          panelA.activate(shot)
          settled()
          gate.command = ["mv", file + ".away", file]
          gate.running = true
          waitUntil(function() { return !gate.running }, "the original is back")
        } else {
          root.pressReply = "busy"
          panelA.pressAction(row, 0)
          release("invokeCenterActionWithApproval")
          settled()
        }
        waitUntil(function() { return feedback(panelA) === expected }, "A displays its own feedback")
        waitUntil(function() { return feedback(panelB) === "" && headerError(panelB) === "" }, "B starts without A's feedback")
        root.pressReply = "invalid"
        panelB.pressAction(row, 0)
        const keptWhileRunning = store.pressingAction && feedback(panelA) === expected
        release("invokeCenterActionWithApproval")
        settled()
        check(keptWhileRunning, "starting B's action keeps A's feedback")
        check(headerError(panelB) === "The notification action request was invalid.", "B displays its own failure")
        check(feedback(panelA) === expected, "B's failure keeps A's feedback")
        reopen(panelB)
        check(headerError(panelB) === "" && feedback(panelA) === expected, "closing and reopening B keeps A's feedback")
        root.pressReply = "approval"
        panelB.pressAction(row, 0)
        release("invokeCenterActionWithApproval")
        settled()
        check(headerError(panelB).includes("approval prompt") && feedback(panelA) === expected, "only B shows its approval hint")
        root.pressReply = "invoked"
        panelB.pressAction(row, 0)
        release("invokeCenterActionWithApproval")
        settled()
        check(!panelB.opened && feedback(panelA) === expected, "B succeeds and closes while A keeps its feedback")
        reopen(panelA)
        waitUntil(function() { return feedback(panelA) === "" && headerError(panelA) === "" }, "A's next visit renders without the retired message")
      }

      function test_6_delayed_opener_success_settles_the_archive() {
        open(panelA); open(panelB)
        var shot = store.entries.filter(function(entry) { return entry.fileAction === "edit-screenshot" })[0]
        check(!!shot, "the screenshot row is listed")
        panelA.activate(shot)
        check(store.rowAction !== null && store.rowAction.phase === "opening", "the opener runs")
        reopen(panelA)
        release("omasnap")
        settled()
        waitUntil(function() { return !store.entries.some(function(entry) { return entry.key === shot.key }) }, "the opened row leaves the list")
        root.stored = null
        reader.running = true
        waitUntil(function() { return root.stored !== null }, "the archive was read")
        check(root.stored.indexOf(shot.key) < 0, "the opened row is gone from the archive")
        check(panelA.opened && panelB.opened, "the success closes no panel of another visit")
      }

      onCompletedChanged: if (completed) {
        console.log("ACTION_VISITS", qtest_results.passCount, "passed", qtest_results.failCount, "failed")
        console.log("FOAMY DONE")
        Qt.quit()
      }
    }
  }
}
"""

# Each action waits until the test opens its gate ($HOME/gate-NAME), then
# goes on once. A gate that never opens fails the action, bounded below the
# center's 5 s deadline for invokeDefaultWithApproval.
WAIT = r"""gate="$HOME/gate-$1"
for _ in $(seq 1 400); do [ -e "$gate" ] && break; sleep 0.01; done
[ -e "$gate" ] || { echo "gate $1 never opened" >&2; exit 1; }
rm -f "$gate"
"""
FAKEBIN = {
    # Reaches only this run's shell (the harness root is next to FOAMY_OUT).
    "omarchy-shell": '#!/bin/bash\n[ "$1" = -q ] && shift\n'
    + "wait_gate() {\n"
    + WAIT
    + "}\n"
    + 'case "$2" in invokeCenterActionWithApproval | invokeDefaultWithApproval) wait_gate "$2" || exit 1 ;; esac\n'
    + 'exec qs ipc -n -p "${FOAMY_OUT%/out}/shell" call "$@"\n',
    "xdg-open": "#!/bin/sh\nexit 0\n",
    # The editor the opener prefers: it opens the private copy after its gate.
    "omasnap": "#!/bin/bash\nwait_gate() {\n" + WAIT + "}\nwait_gate omasnap || exit 3\n",
}


def write_fixtures(home):
    state = home / ".local/state/omarchy/notifications"
    history = state / "history"
    history.mkdir(parents=True)
    (state / "popups").mkdir()
    image = home / "screenshot.png"
    image.write_bytes(png())
    stamp = int(time.time() * 1000)
    (history / f"{stamp}-1.json").write_text(
        json.dumps({"timestamp": stamp, "app": "Chat", "summary": "A message", "body": "Hello"})
    )
    (history / f"{stamp + 1}-2.json").write_text(
        json.dumps(
            {
                "timestamp": stamp + 1,
                "app": "omarchy-action",
                "summary": "Screenshot saved to clipboard and file",
                "body": "Edit with Super + Alt + , (or click this)",
                "image": str(image),
                "execArgv": json.dumps(["omasnap", str(image)]),
            }
        )
    )


status = 0
for host in harness.available_hosts(what="action-visits"):
    run = harness.Run(host, SHELL, plugin=PLUGIN, prefix=f"foamy-center-visits-{host}-", fakebin=FAKEBIN)
    write_fixtures(run.base / "home")
    run.run(timeout=180)
    passed = f"ACTION_VISITS {CASES + 1} passed 0 failed" in run.log
    warnings = [
        line for line in run.log.splitlines() if "WARN" in line and "/plugin/" in line and "/plugin/kit/" not in line
    ]
    if run.ok and passed and not warnings and not run.host_commands():
        print(f"{host}: action-visits passed")
        run.cleanup()
    else:
        status = 1
        print(run.log)
        print("\n".join(warnings))
        print("host commands ran:", *run.host_commands(), sep="\n  ")
        print(f"{host}: action-visits FAILED; log at {run.base}")
sys.exit(status)
