"""A row action belongs to the panel visit that started it. Omarchy builds a
bar, and so a panel, per monitor, and all of them share one Service. Loads
the real Service and two real Panels (two monitors) offscreen, with a model
of Foamy Notifications that answers each action only when the test opens its
gate:

- a delayed live button success and a delayed default action success close
  only the visit that started them: not the same panel opened again and not
  the other monitor's panel;
- header and screenshot errors survive another visit's actions and end with their own visit;
- a delayed answer from a Foamy that was replaced meanwhile closes nothing,
  says nothing and does not block the next action;
- a screenshot viewer that fails after handoff leaves the archived row available for retry.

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
CASES = 8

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
  property string revision: "first"
  property var labels: ["Reply"]
  property var received: []
  property int snapshots: 0
  property var presses: []
  property var defaults: []
  QtObject {
    id: registry
    property var installedPlugins: ({"foamy.notifications": {id: "foamy.notifications"}})
  }
  // Foamy Notifications (Service.qml resolveSource).
  // A plain IpcHandler: the center reaches it through omarchy-shell, whose
  // test double holds each action until the test opens its gate.
  IpcHandler {
    target: "foamy.notifications"
    function storeInfo(): string {
      var path = Quickshell.env("HOME") + "/.local/state/omarchy/notifications/"
      return JSON.stringify({layout: "foamy-files", version: 2, ready: true, state: path + "state.json",
                             popups: path + "popups", history: path + "history", handled: path + "handled"})
    }
    function ping(): string { return "ok" }
    function preferences(): string { return "" }
    function centerActionsV2(): string {
      root.snapshots++
      var actions = {}
      store.entries.forEach(function(entry) {
        if (/^[0-9]+-[0-9]+$/.test(entry.key) && !entry.fileAction)
          actions[entry.key] = {revision: root.revision, labels: root.labels}
      })
      return JSON.stringify(actions)
    }
    function invokeCenterActionV2(key: string, index: string, revision: string): string {
      root.received = root.received.concat([revision])
      if (revision !== root.revision) return "stale"
      root.presses = root.presses.concat([key + "/" + index])
      return root.pressReply
    }
    function invokeDefaultV2(key: string, revision: string): string {
      root.received = root.received.concat([revision])
      if (revision !== root.revision) return "stale"
      root.defaults = root.defaults.concat([key])
      return root.defaultReply
    }
  }
  IpcHandler {
    target: "legacyFoamy"
    function invokeDefault(key: string): string {
      root.defaults = root.defaults.concat([key])
      return "invoked"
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
  // Opens one gate: the omarchy-shell or viewer double waiting on it goes on.
  Process { id: gate }
  FileView { id: failedViewer; path: Quickshell.env("HOME") + "/viewer-result"; watchChanges: true; onFileChanged: reload() }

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
        waitUntil(function() { return store.sourceKind === "foamy" && store.entries.length === 2 }, "the Foamy source and both rows load")
        // Foamy lists buttons for rows it has; the rows arrived after its first answer.
        store.refreshLiveActions()
        waitUntil(function() { return store.liveActions[message().key]?.labels.length === 1 }, "the button is listed")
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
        panelA.pressAction(row, 0, store.liveActions[row.key])
        check(store.pressingAction, "the press waits for Foamy")
        // The visit that pressed ends; a new visit and the other monitor's panel are open.
        reopen(panelA)
        release("invokeCenterActionV2")
        settled()
        check(root.presses.length === 1, "Foamy ran the action once")
        check(panelA.opened, "the success leaves the reopened panel open")
        check(panelB.opened, "the success leaves the other monitor's panel open")
        check(headerError(panelA) === "" && headerError(panelB) === "", "no panel shows feedback")
        // A press in the present visit closes that visit, and only that panel.
        panelB.pressAction(row, 0, store.liveActions[row.key])
        release("invokeCenterActionV2")
        settled()
        waitUntil(function() { return !panelB.opened }, "the visit that pressed closes")
        check(panelA.opened, "the other monitor's panel stays open")
      }

      function test_2_delayed_default_success_closes_only_its_visit() {
        open(panelA); open(panelB)
        var row = message()
        panelB.activate(row, store.liveActions[row.key])
        check(store.rowAction !== null && store.rowAction.phase === "asking", "the click asks Foamy")
        reopen(panelB)
        release("invokeDefaultV2")
        settled()
        check(root.defaults.length === 1, "Foamy ran the default action once")
        check(panelA.opened && panelB.opened, "the success closes no panel of another visit")
        panelA.activate(row, store.liveActions[row.key])
        release("invokeDefaultV2")
        settled()
        waitUntil(function() { return !panelA.opened }, "the visit that clicked closes")
        check(panelB.opened, "the other monitor's panel stays open")
      }

      function test_3_error_shows_only_in_its_visit() {
        open(panelA); open(panelB)
        var row = message()
        root.pressReply = "busy"
        panelA.pressAction(row, 0, store.liveActions[row.key])
        reopen(panelA)
        release("invokeCenterActionV2")
        settled()
        check(store.focusError !== "", "the service has the error")
        check(headerError(panelA) === "" && headerError(panelB) === "", "no other visit shows the old error")
        panelB.pressAction(row, 0, store.liveActions[row.key])
        release("invokeCenterActionV2")
        settled()
        waitUntil(function() { return headerError(panelB) === "This notification is already being opened. Try again." }, "the visit that pressed shows its error")
        check(headerError(panelA) === "", "the other monitor's panel does not")
        check(panelA.opened && panelB.opened, "an error closes nothing")
      }

      function test_4_stale_answer_counts_for_nothing() {
        open(panelA); open(panelB)
        var row = message()
        var before = root.presses.length
        panelA.pressAction(row, 0, store.liveActions[row.key])
        // Foamy is looked at again (it may have been replaced): the press is dropped.
        store.resolveSource()
        waitUntil(function() { return store.rowAction === null && store.sourceKind === "foamy" && store.liveActions[row.key]?.labels.length === 1 }, "the new Foamy is ready")
        release("invokeCenterActionV2")
        waitUntil(function() { return root.presses.length === before + 1 }, "the old Foamy answered late")
        settled()
        check(panelA.opened && panelB.opened, "the late answer closes nothing")
        check(store.focusError === "" && headerError(panelA) === "" && headerError(panelB) === "", "the late answer says nothing")
        // The next press is not blocked by the dropped one.
        panelA.pressAction(row, 0, store.liveActions[row.key])
        check(store.pressingAction, "the next press goes")
        release("invokeCenterActionV2")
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
        const shot = store.entries.find(entry => entry.fileAction === "screenshot-buttons")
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
          panelA.pressAction(shot, 1)
          settled()
          gate.command = ["mv", file + ".away", file]
          gate.running = true
          waitUntil(function() { return !gate.running }, "the original is back")
        } else {
          root.pressReply = "busy"
          panelA.pressAction(row, 0, store.liveActions[row.key])
          release("invokeCenterActionV2")
          settled()
        }
        waitUntil(function() { return feedback(panelA) === expected }, "A displays its own feedback")
        waitUntil(function() { return feedback(panelB) === "" && headerError(panelB) === "" }, "B starts without A's feedback")
        root.pressReply = "invalid"
        panelB.pressAction(row, 0, store.liveActions[row.key])
        const keptWhileRunning = store.pressingAction && feedback(panelA) === expected
        release("invokeCenterActionV2")
        settled()
        check(keptWhileRunning, "starting B's action keeps A's feedback")
        check(headerError(panelB) === "The notification action request was invalid.", "B displays its own failure")
        check(feedback(panelA) === expected, "B's failure keeps A's feedback")
        reopen(panelB)
        check(headerError(panelB) === "" && feedback(panelA) === expected, "closing and reopening B keeps A's feedback")
        root.pressReply = "invoked"
        panelB.pressAction(row, 0, store.liveActions[row.key])
        release("invokeCenterActionV2")
        settled()
        check(!panelB.opened && feedback(panelA) === expected, "B succeeds and closes while A keeps its feedback")
        reopen(panelA)
        waitUntil(function() { return feedback(panelA) === "" && headerError(panelA) === "" }, "A's next visit renders without the retired message")
      }

      function test_6_viewer_fails_after_handoff() {
        open(panelA); open(panelB)
        var shot = store.entries.filter(function(entry) { return entry.fileAction === "screenshot-buttons" })[0]
        check(!!shot, "the screenshot row is listed")
        release("fail-viewer")
        panelA.activate(shot)
        check(store.rowAction !== null && store.rowAction.phase === "opening", "the opener runs")
        reopen(panelA)
        settled()
        release("viewer")
        waitUntil(function() { return failedViewer.text() === "failed" }, "the detached viewer reached its failure")
        waitUntil(function() { return !store.openedQueue.length }, "archive operations finished")
        root.stored = null
        reader.running = true
        waitUntil(function() { return root.stored !== null }, "the archive was read")
        check(root.stored.indexOf(shot.key) >= 0, "a late viewer failure must keep the screenshot in the archive")
        check(panelA.opened && panelB.opened, "the success closes no panel of another visit")
      }

      function test_7_replacement_during_interaction() {
        open(panelB)
        const row = message()
        const index = panelB.rows.findIndex(item => item.entry && item.entry.key === row.key)
        panelB.list.positionViewAtIndex(index, ListView.Contain)
        const card = panelB.list.itemAtIndex(index).card
        const button = findChild(card, "notificationRowAction")
        waitUntil(() => button && button.visible && button.width > 0, "the first owner's button is visible")
        const presses = root.presses.length, defaults = root.defaults.length
        mousePress(button, button.width / 2, button.height / 2)
        root.revision = "second"
        mouseRelease(button, button.width / 2, button.height / 2)
        release("invokeCenterActionV2")
        settled()
        waitUntil(() => store.liveActions[row.key]?.revision === "second", "a stale button refreshes the action list")
        check(root.received.slice(-1)[0] === "first" && root.presses.length === presses, "a stale button invokes neither owner")
        check(panelB.opened && card.actions.length === 0 && message().key === row.key, "new labels stay hidden on the old archive row")

        mouseClick(card, 20, 12)
        release("invokeDefaultV2")
        settled()
        check(root.received.slice(-1)[0] === "" && root.defaults.length === defaults && panelB.opened,
              "a mismatched archive can only probe for a fallback")

        root.revision = "first"
        store.refreshLiveActions()
        waitUntil(() => card.live?.revision === "first", "archive and action list agree before the default press")
        mousePress(card, 20, 12)
        root.revision = "second"
        root.labels = ["   "]
        // The archive arrives before the live default-only snapshot.
        store.entries = store.entries.map(item => item.key === row.key ? Object.assign({}, item, {actionRevision: "second"}) : item)
        store.entriesReset()
        check(!card.live, "old labels stay hidden on the newer archive row")
        store.refreshLiveActions()
        waitUntil(() => card.live?.revision === "second", "the new default owner is rendered before release")
        check(!findChild(card, "notificationRowActions").visible, "the blank button takes no space")
        const reads = root.snapshots
        mouseRelease(card, 20, 12)
        release("invokeDefaultV2")
        settled()
        check(root.received.slice(-1)[0] === "first" && root.defaults.length === defaults, "the release keeps the pressed default owner")
        waitUntil(() => root.snapshots > reads, "the stale default refreshes actions")
        check(panelB.opened && message().key === row.key && store.focusError === "", "the stale default keeps the row and visit")

        mouseClick(card, 20, 12)
        release("invokeDefaultV2")
        settled()
        check(root.received.slice(-1)[0] === "second" && root.defaults.length === defaults + 1 && !panelB.opened,
              "a fresh click invokes the default even with a blank secondary button")

        open(panelB)
        release("legacy")
        store.refreshLiveActions()
        waitUntil(() => !store.liveActionsLoading && !store.liveActions[row.key], "the legacy peer has no V2 offer")
        panelB.activate(message(), null)
        release("invokeDefaultV2")
        settled()
        check(panelB.opened && root.defaults.length === defaults + 1 && message().key === row.key
              && store.focusError === "Could not confirm whether the notification action ran.",
              "the legacy peer leaves the visit open for explicit app focus")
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
# center's 5 s deadline for invokeDefaultV2.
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
    + 'case "$2" in invokeCenterActionV2 | invokeDefaultV2) wait_gate "$2" || exit 1 ;; esac\n'
    + 'if [[ "$1" = foamy.notifications && -e "$HOME/gate-legacy" ]]; then shift; set -- legacyFoamy "$@"; fi\n'
    + 'exec qs ipc -n -p "${FOAMY_OUT%/out}/shell" call "$@"\n',
    "xdg-open": '#!/bin/bash\n[ -e "$HOME/gate-fail-viewer" ] || exit 0\nwait_gate() {\n'
    + WAIT
    + '}\nwait_gate viewer || exit 3\nprintf failed > "$HOME/viewer-result"\nexit 7\n',
    "omasnap": "#!/bin/sh\nexit 1\n",
}


def write_fixtures(home):
    (home / "viewer-result").write_text("waiting")
    state = home / ".local/state/omarchy/notifications"
    history = state / "history"
    history.mkdir(parents=True)
    (state / "popups").mkdir()
    image = home / "screenshot.png"
    image.write_bytes(png())
    stamp = int(time.time() * 1000)
    (history / f"{stamp}-1.json").write_text(
        json.dumps(
            {"timestamp": stamp, "actionRevision": "first", "app": "Chat", "summary": "A message", "body": "Hello"}
        )
    )
    open_image = ["xdg-open", str(image)]
    edit_image = ["omasnap", "--recent", "0123456789abcdef" * 2, str(image)]
    (history / f"{stamp + 1}-2.json").write_text(
        json.dumps(
            {
                "timestamp": stamp + 1,
                "app": "omarchy-action",
                "summary": "Screenshot saved to clipboard and file",
                "body": "Edit with Super + Alt + , (or click this)",
                "image": str(image),
                "execArgv": json.dumps(open_image),
                "execActions": json.dumps(
                    [{"label": "Open", "argv": open_image}, {"label": "Edit", "argv": edit_image}]
                ),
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
