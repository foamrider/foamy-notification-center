import QtQuick
import Quickshell
import Quickshell.Io
import "." as Plugin
import "Model.js" as Model
import "components"
import "kit"
import "kit/FoamyNative.js" as FoamyNative

// The archive, mounted once for the shell.
//
// Omarchy builds a bar per monitor. If the watcher and the in-memory list
// lived on the widget, each screen would have its own lastSeen and its own
// entries, and marking read or clearing on one would leave the other as it
// was. The on-disk store is already shared; this is the QML owner of the
// processes that talk to it.
Item {
  id: root
  width: 0
  height: 0
  visible: false

  property var shell: null
  property var manifest: null
  property var pluginRegistry: null
  property var barWidgetRegistry: null
  property string omarchyPath: ""

  property int keepDays: 30
  property int maxItems: 1000
  property bool showPreview: true
  // Paging: the list loads listLimit rows (pages of pageSize, up to maxItems);
  // hasMore says the archive holds more. A search runs in the store over the
  // whole archive, not just the loaded page.
  property int pageSize: 500
  property int listLimit: pageSize
  property bool hasMore: false
  property string searchQuery: ""
  onSearchQueryChanged: reloadArchive.restart()
  // The search the running read was started with, and the one `entries`
  // answer. Until a read for a new search ends, the rows answer the old one.
  property string listQuery: ""
  property string entriesQuery: ""
  // A list read is running. Paging waits for it: the panel checks again when
  // it ends, so one request never jumps two pages.
  readonly property bool listing: listProc.running
  function loadMore() {
    if (entriesQuery !== searchQuery || !hasMore || listLimit >= maxItems || listProc.running)
      return
    listLimit = Math.min(maxItems, listLimit + pageSize)
    load()
  }

  BrowserIcons {
    id: browserIcons
    helper: root.helper
    onUpdated: root.browserIconsUpdated()
  }
  signal browserIconsUpdated
  function faviconSource(row) {
    return row ? browserIcons.source(row) : ""
  }
  function warmBrowserIcons(rows) {
    browserIcons.warm(rows)
  }

  property var entries: []
  // Keep removals authoritative while watcher events and older reads drain.
  // The disk store retains the same tombstones across shell restarts.
  property var removedKeys: ({})
  property double lastSeen: 0
  property bool loaded: false
  property bool loadPending: false
  property string loadError: ""
  property int archiveRevision: 0
  property int listRevision: 0
  property int listLoadCount: 0
  property string removalError: ""
  readonly property int removeBatchSize: 200
  readonly property int removeQueueLimit: 20000
  property var pendingRemovalKeys: []
  property var activeRemovalKeys: []
  property var drainingRemovalBatches: []
  property int drainingRemovalCount: 0

  readonly property bool watching: watchProc.running

  // Unread state comes from the unfiltered newest page, never from search results.
  property var unreadSource: []
  readonly property var unreadState: Model.unreadState(unreadSource, lastSeen)
  readonly property int unread: unreadState.unread
  // Every loaded row is unread and more exist: the badge says "N+".
  readonly property bool unreadCapped: hasMore && unread >= unreadSource.length && unread > 0
  readonly property bool hasCriticalUnread: unreadState.hasCriticalUnread

  // The store helper (bin/<arch>/foamy-notification-center-helper, foamy-kit FoamyNative).
  readonly property string helper: "foamy-notification-center-helper"
  readonly property string pluginDir: FoamyNative.localPath(Qt.resolvedUrl("."))
  // No helper binary for this CPU: say so once and start nothing again.
  property bool helperUnavailable: false
  function storeUnavailable(exitCode) {
    if (!FoamyNative.unavailable(exitCode))
      return false
    if (!root.helperUnavailable)
      console.warn("Notification history: " + FoamyNative.UNAVAILABLE_TEXT)
    root.helperUnavailable = true
    root.loadError = FoamyNative.UNAVAILABLE_TEXT
    return true
  }

  // ------------------------------------------------ the notification source
  //
  // Contract v2 with foamy.notifications (README "Foamy Notifications contract"):
  // its file locations come from `storeInfo` over IPC; they are read-only here.
  // Without Foamy the source is stock Omarchy's live/history arrays.
  property string sourceKind: ""
  property var sourceInfo: ({})
  FoamyPeerIpc {
    id: peer
  }
  readonly property bool foamySource: sourceKind === "foamy" || sourceKind === "legacy"
  // Foamy runs a sender's command only after the user approved it in Foamy's
  // own prompt (`storeInfo.commandApproval`). Only such a Foamy is asked to
  // run a notification's click or buttons, and only through the names only
  // it has (invokeDefaultWithApproval, invokeCenterActionWithApproval): an
  // older Foamy that took this one's place answers them with an error and runs
  // nothing. With any other source the center uses its fixed image opener or
  // app focus instead.
  // Set from each storeInfo answer; cleared while the peer changes, so a
  // cached answer never outlives the Foamy that gave it.
  property bool peerApproves: false
  readonly property bool foamyApproves: sourceKind === "foamy" && peerApproves
  // Counts each new look at the peer (distrustPeer). Every call to Foamy
  // keeps the number it was made under, and a reply made under an older one
  // is dropped: a late reply from the Foamy that was replaced can neither
  // set the source, the gate, the buttons or the list, nor report an error.
  property int peerGeneration: 0

  // Forget what the last Foamy said about its approval gate, and the buttons
  // and approved commands read from it.
  function distrustPeer() {
    peerGeneration++
    peerApproves = false
    persistenceReading = false
    persistenceAgain = false
    liveActions = ({})
    liveActionsLoading = false
    liveActionsAgain = false
    approvedCommands = {
      state: "loading",
      commands: []
    }
    approvalsError = ""
    approvalsLoading = false
    approvalsAgain = false
    // A press waiting for the old Foamy's answer: the new one may take a press.
    if (rowAction !== null && rowAction.phase === "pressing")
      rowAction = null
  }

  function resolveSource() {
    distrustPeer()
    var generation = peerGeneration
    peer.call("foamy.notifications", "storeInfo", [], function (ok, output) {
      if (generation !== root.peerGeneration)
        return
      var info = null
      try {
        info = ok ? JSON.parse(output) : null
      } catch (e) {
        info = null
      }
      if (info && info.layout === "foamy-files" && Number(info.version) >= 2) {
        if (!info.ready) {
          sourceRetry.restart()
          return
        }
        root.useSource("foamy", info)
        root.peerApproves = info.commandApproval === true
        if (root.peerApproves) {
          root.refreshLiveActions()
          root.refreshApprovedCommands()
        }
        return
      }
      // An older Foamy answers ping but has no storeInfo: its per-file layout.
      peer.call("foamy.notifications", "ping", [], function (pinged, answer) {
        if (generation !== root.peerGeneration)
          return
        root.useSource(pinged && String(answer).trim() === "ok" ? "legacy" : "stock", {})
      })
    })
  }
  Timer {
    id: sourceRetry
    interval: 2000
    onTriggered: root.resolveSource()
  }

  function useSource(kind, info) {
    var same = kind === sourceKind && JSON.stringify(info) === JSON.stringify(sourceInfo)
    sourceKind = kind
    sourceInfo = info
    refreshSettingsPersistence()
    if (same && watchProc.running)
      return
    sourceRestartPending = true
    if (watchProc.running)
      watchProc.running = false
    else {
      restartWatch.interval = 50
      restartWatch.restart()
    }
  }

  // The watcher reads every archive setting (keepDays, maxItems, previews) and
  // the source from its environment once, at start: any change restarts it
  // (debounced), even when the daemon/source itself did not change.
  onStoreEnvironmentChanged: if (watchProc.running) {
    sourceRestartPending = true
    watchProc.running = false
  }

  readonly property var storeEnvironment: {
    var env = {
      "NC_KEEP_DAYS": String(root.keepDays),
      "NC_MAX_ITEMS": String(root.maxItems),
      "NC_PREVIEWS": root.showPreview ? "1" : "0",
      "NC_SOURCE": root.sourceKind || "stock"
    }
    if (root.sourceKind === "foamy") {
      env.NC_SRC_DIR = String(root.sourceInfo.popups || "")
      env.NC_SRC_HISTORY = String(root.sourceInfo.history || "")
      env.NC_HANDLED = String(root.sourceInfo.handled || "")
      env.NC_STATE_FILE = String(root.sourceInfo.state || "")
    } else if (root.sourceKind === "legacy") {
      // Foamy before contract v2 kept one file per notification under XDG_STATE_HOME.
      var state = Quickshell.env("XDG_STATE_HOME") || Quickshell.env("HOME") + "/.local/state";
      env.NC_SRC_DIR = state + "/omarchy/notifications"
      env.NC_STATE_FILE = state + "/omarchy/notifications.json"
    }
    return env
  }

  // Buttons Foamy Notifications can still press for a notification it received
  // live in this shell (its memory, at most 24 h): { key: [label, …] }. Only
  // labels cross; Foamy runs the action, so nothing sender-chosen is stored or
  // run here. Re-read when the panel opens and when Foamy says they changed.
  property var liveActions: ({})
  property bool liveActionsLoading: false
  property bool liveActionsAgain: false
  function refreshLiveActions() {
    if (!foamyApproves) {
      liveActions = ({})
      return
    }
    if (liveActionsLoading) {
      liveActionsAgain = true
      return
    }
    liveActionsLoading = true
    var generation = peerGeneration
    peer.call("foamy.notifications", "centerActions", [], function (ok, output) {
      // The peer changed while this was asked: its answer counts for nothing
      // (distrustPeer already let a new question go).
      if (generation !== root.peerGeneration)
        return
      root.liveActionsLoading = false
      root.liveActions = ok && root.foamyApproves ? Model.parseLiveActions(output) : ({})
      if (root.liveActionsAgain) {
        root.liveActionsAgain = false
        root.refreshLiveActions()
      }
    })
  }
  // The commands Foamy runs on a click without asking (its "Always allow"
  // list), for the settings page. Read and removed over IPC; Foamy owns the
  // list and only its own prompt adds to it. Re-read when the settings open
  // and when Foamy says the list changed (`peerChanged approvals`).
  property var approvedCommands: ({
      state: "loading",
      commands: []
    })
  property string approvalsError: ""
  property bool approvalsLoading: false
  property bool approvalsAgain: false
  function refreshApprovedCommands() {
    if (!foamyApproves) {
      approvedCommands = {
        state: "loading",
        commands: []
      }
      return
    }
    if (approvalsLoading) {
      approvalsAgain = true
      return
    }
    approvalsLoading = true
    var generation = peerGeneration
    peer.call("foamy.notifications", "approvedCommands", [], function (ok, output) {
      if (generation !== root.peerGeneration)
        return
      root.approvalsLoading = false
      // "failed": this center could not read the list; unlike Foamy's own
      // "unreadable", that says nothing about which commands Foamy allows.
      root.approvedCommands = !root.foamyApproves ? {
        state: "loading",
        commands: []
      } : ok ? Model.parseApprovedCommands(output) : {
        state: "failed",
        commands: []
      }
      if (root.approvalsAgain) {
        root.approvalsAgain = false
        root.refreshApprovedCommands()
      }
    })
  }
  function removeApprovedCommand(argv) {
    if (!foamyApproves || !Array.isArray(argv))
      return
    approvalsError = ""
    var generation = peerGeneration
    // An object, not a bare array: `qs ipc call` splits an argument written as [a,b].
    peer.call("foamy.notifications", "removeApprovedCommand", [JSON.stringify({
        argv: argv
      })], function (ok, output) {
      if (generation !== root.peerGeneration)
        return
      var result = ok ? String(output || "").trim() : ""
      // "missing": already gone, which is what the user asked for.
      if (result !== "ok" && result !== "missing" && result !== "pending")
        root.approvalsError = "Couldn't remove the command. Try again."
      root.refreshApprovedCommands()
    })
  }

  // The one row action in flight, or null. Each click or button press makes
  // a new record, and every answer checks that the record is still the
  // current one, so an answer for an action that ended or was dropped
  // changes nothing:
  //   phase       "pressing": a live button waits for Foamy's answer
  //               "asking": invokeDefaultWithApproval runs in focusProc
  //               "opening": the fixed image opener runs in focusProc
  //               "focusing": the app focus helper runs in focusProc
  //   visit       the panel visit that started it: only that visit closes
  //               on success or shows the action's feedback
  //   generation  peerGeneration when it started: a reply from a Foamy that
  //               was replaced since counts for nothing
  //   entry       the row clicked
  //   revision    the row version a success may dismiss ("" for none)
  //   intent      the picture intent ("view-image", "edit-screenshot") or ""
  // Archive changes (removeOpened, load) follow the action's own result,
  // whichever visit is open by then.
  property var rowAction: null
  readonly property bool pressingAction: rowAction !== null && rowAction.phase === "pressing"
  // IPC reports the latest action. Each panel retains the feedback for its own visit.
  property var lastActionFeedback: null
  readonly property string focusError: lastActionFeedback ? lastActionFeedback.message : ""
  signal actionApprovalPending(var visit)
  // The action that `visit` started succeeded: that visit closes.
  signal focusCompleted(var visit)

  function startRowAction(phase, row, visit, intent) {
    rowAction = {
      phase: phase,
      visit: visit || null,
      generation: peerGeneration,
      entry: row,
      revision: typeof row.revision === "string" && /^[0-9a-f]{64}$/.test(row.revision) ? row.revision : "",
      intent: intent || ""
    }
    lastActionFeedback = {
      visit: rowAction.visit,
      message: ""
    }
  }
  // A new object, so bindings on rowAction see the change.
  function advanceRowAction(changes) {
    rowAction = Object.assign({}, rowAction, changes)
  }
  function actionFailed(operation, message) {
    lastActionFeedback = {
      visit: operation.visit,
      message: message,
      key: operation.intent ? operation.entry.key : "",
      revision: operation.revision
    }
  }

  function pressAction(row, index, visit) {
    if (row && row.fileAction === "screenshot-buttons") {
      if (index === 0 || index === 1)
        focusNotification(row, true, index === 1 ? "edit-screenshot" : "view-image", visit)
      return
    }
    // liveActions holds buttons only while foamyApproves: distrustPeer and
    // refreshLiveActions empty it otherwise, so a listed button is the gate.
    if (rowAction !== null || !row || !/^[0-9]+-[0-9]+$/.test(String(row.key)) || !(index >= 0 && index < (liveActions[row.key] || []).length))
      return
    startRowAction("pressing", row, visit, "")
    var operation = rowAction
    peer.call("foamy.notifications", "invokeCenterActionWithApproval", [String(row.key), String(index)], function (ok, output) {
      // distrustPeer dropped this press: whatever the replaced Foamy did
      // with it says nothing here, and a press made since stays pressing.
      if (root.rowAction !== operation)
        return
      root.rowAction = null
      var result = ok ? String(output || "").trim() : ""
      root.finishLiveAction(result, operation)
      if (result === "busy" || result === "unavailable" || result === "invalid")
        root.refreshLiveActions()
    })
  }

  // Only an immediate invocation closes the panel. A later handled(keys)
  // updates history; Foamy sends no result to the center when a user cancels.
  function finishLiveAction(result, operation) {
    if (result === "invoked")
      root.focusCompleted(operation.visit)
    else if (result === "checking" || result === "approval")
      root.actionApprovalPending(operation.visit)
    else if (result === "busy")
      actionFailed(operation, "This notification is already being opened. Try again.")
    else if (result === "unavailable")
      actionFailed(operation, "This action is no longer available.")
    else if (result === "invalid")
      actionFailed(operation, "The notification action request was invalid.")
    else
      actionFailed(operation, "Could not confirm whether the notification action ran.")
  }

  function runFocusCommand(argv, deadline) {
    focusProc.command = ["timeout", "--kill-after=1s", deadline || "5s"].concat(argv)
    focusProc.launched = true
    focusProc.running = true
  }

  function focusNotification(row, useDefault, intent, visit) {
    if (rowAction !== null || !row || !/^([0-9]+-[0-9]+|stock-[A-Za-z0-9_-]{1,120})$/.test(String(row.key)))
      return
    if (useDefault === false) {
      startRowAction("focusing", row, visit, "")
      focusSendingApp()
      return
    }
    // Fixed image actions, including Omasnap's live buttons, must open the
    // snapshot of this revision. A live peer would execute the sender's argv.
    if (row.fileAction === "screenshot-buttons" || row.fileAction === "edit-screenshot") {
      startRowAction("opening", row, visit, intent || (row.fileAction === "edit-screenshot" ? "edit-screenshot" : "view-image"))
      focusWithoutAction()
      return
    }
    // Rows imported from stock have no Foamy action identity.
    if (!foamyApproves || String(row.key).startsWith("stock-") || row.fileAction === "view-image") {
      startRowAction("opening", row, visit, "")
      focusWithoutAction()
      return
    }
    startRowAction("asking", row, visit, "")
    // Probe the running daemon, not an installed plugin that may be disabled.
    runFocusCommand(["omarchy-shell", "foamy.notifications", "invokeDefaultWithApproval", String(row.key)])
  }

  // Without a live action: an accepted archived picture opens with the fixed
  // opener; anything else focuses the sending app.
  function focusWithoutAction() {
    var operation = rowAction
    var command = Model.fileCommand(operation.entry, operation.intent)
    if (command) {
      advanceRowAction({
        phase: "opening"
      })
      runFocusCommand(["bash", root.pluginDir + "/bin/open-notification-image"].concat(command), "20s")
    } else if (operation.intent) {
      rowAction = null
      actionFailed(operation, operation.intent === "edit-screenshot" ? "Could not edit the screenshot. No saved preview is available." : "Couldn’t open this screenshot. The original and saved preview are unavailable.")
    } else
      focusSendingApp()
  }

  function focusSendingApp() {
    advanceRowAction({
      phase: "focusing"
    })
    var operation = rowAction
    var app = operation.entry.app
    // The stock helper treats names as regexes; allow only literal app names.
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(app)) {
      rowAction = null
      actionFailed(operation, "Could not identify the sending app.")
      return
    }
    var directory = root.omarchyPath || Quickshell.env("OMARCHY_PATH")
    runFocusCommand(["bash", root.pluginDir + "/bin/focus-notification-app", directory, app.replace(/\./g, "\\.")])
  }

  // Ends the focusProc phase of rowAction (the only record that runs focusProc).
  function finishFocus(exitCode, exitStatus, output) {
    const operation = rowAction
    const succeeded = exitCode === 0 && exitStatus === 0
    if (operation.phase === "asking") {
      // Whatever the replaced Foamy did with the click, it says nothing here:
      // no closing, no guidance, no fallback.
      if (operation.generation !== peerGeneration) {
        rowAction = null
        return
      }
      const result = succeeded ? String(output || "").trim() : ""
      // An unanswered request might already have run. Only an explicit
      // unavailable reply lets the fixed opener or app focus take over.
      if (result === "unavailable") {
        focusWithoutAction()
        return
      }
      rowAction = null
      finishLiveAction(result, operation)
      return
    }
    const opening = operation.phase === "opening"
    if (opening && exitStatus === 0 && (exitCode === 6 || exitCode === 7)) {
      rowAction = null
      actionFailed(operation, exitCode === 7 ? "Center cannot verify the cached image because file leases are unavailable. If you still have the original, open it from its folder." : "The image cache is full. Close an editor or wait a minute, then try again.")
      return
    }
    if (opening && exitStatus === 0 && exitCode === 5) {
      // The row changed since the panel showed it: nothing opens and nothing
      // is removed; the panel reloads to show the present row.
      rowAction = null
      root.load()
      return
    }
    if (opening && exitStatus === 0 && (exitCode === 2 || exitCode === 4)) {
      if (operation.intent) {
        rowAction = null
        actionFailed(operation, operation.intent === "edit-screenshot" ? "Could not edit the screenshot. No saved preview is available." : "Couldn’t open this screenshot. The original and saved preview are unavailable.")
        return
      }
      // The opener refused the copy, or it is gone: focus the app as for a
      // notification without a picture, keeping the row version the opener
      // answered for ("revision REVISION").
      const named = /^revision ([0-9a-f]{64})$/.exec(String(output || "").trim())
      advanceRowAction({
        revision: named ? named[1] : ""
      })
      focusSendingApp()
      return
    }
    rowAction = null
    if (succeeded) {
      const result = String(output || "").trim()
      if (opening && (result === "full-size-preview" || (operation.intent === "edit-screenshot" && result === "edit-preview"))) {
        actionFailed(operation, result === "full-size-preview" ? "Could not prepare the full-size screenshot. Showing the saved preview." : "Couldn’t edit the original. Showing the saved preview.")
        return
      }
      // A row leaves history after the opener only while it is still the
      // version the opener saw ("original REVISION", or the revision before
      // the app focus). A row whose copy the viewer is opening ("copy"), or
      // whose version is unknown, stays: removing it deletes the copy or
      // could delete a newer notification with the same key.
      const opened = /^original ([0-9a-f]{64})$/.exec(result)
      if (opening) {
        if (opened)
          removeOpened(operation.entry.key, opened[1])
      } else if (operation.revision)
        removeOpened(operation.entry.key, operation.revision)
      root.focusCompleted(operation.visit)
    } else if (opening || exitCode !== 3 || exitStatus !== 0) {
      // Focus exit 3 means the sender has no window. Keep its row without an error.
      actionFailed(operation, opening ? "Could not open the image. Check that the file and its app are available, then try again." : "Could not focus the sending app. Open the app and try again.")
      console.warn(opening ? "Notification image opening failed:" : "Notification focus failed:", exitCode, exitStatus)
    }
  }

  // `opened KEY REVISION` removes the row under the store lock only while it
  // is unchanged, and tombstones the key as `remove` does (so a later sync
  // brings no newer row with this key back). Then the panel and Foamy's copy
  // follow without a second archive write. One call at a time; clicks queue
  // (at most 100).
  property var openedQueue: []
  function removeOpened(key, revision) {
    // A new round of removals starts without the last one's error.
    if (!openedProc.running && openedQueue.length === 0 && activeRemovalKeys.length === 0 && pendingRemovalKeys.length === 0)
      removalError = ""
    if (openedQueue.length >= 100) {
      removalError = "Could not dismiss notifications. Try again."
      console.warn("Notification removal after opening skipped: too many pending")
      return
    }
    openedQueue = openedQueue.concat([[key, revision]])
    startOpened()
  }
  function startOpened() {
    if (openedProc.running || openedQueue.length === 0)
      return
    if (root.helperUnavailable) {
      // Nothing can run any more: drop what waits and say why.
      openedQueue = []
      removalError = FoamyNative.UNAVAILABLE_TEXT
      return
    }
    openedProc.acknowledged = false
    openedProc.key = openedQueue[0][0]
    openedProc.command = root.storeCommand(["opened"].concat(openedQueue[0]))
    openedQueue = openedQueue.slice(1)
    openedProc.launched = true
    openedProc.running = true
  }
  function finishOpened(exitCode, exitStatus, output) {
    const succeeded = exitCode === 0 && exitStatus === 0
    let reply = {}
    try {
      reply = JSON.parse(String(output || "")) || {}
    } catch (error) {
      reply = {}
    }
    const removed = reply.removed
    // false: the row changed after the click and stays.
    if (succeeded && removed === true) {
      if (!openedProc.acknowledged)
        removedByHelper(openedProc.key)
      // The row is gone; only an image copy was left behind.
      if (reply.cleaned === false)
        console.warn("Notification picture copy could not be deleted:", openedProc.key)
    } else if (!succeeded || removed !== false) {
      if (!storeUnavailable(exitCode))
        removalError = "Could not dismiss notifications. Try again."
      console.warn("Notification removal after opening failed:", exitCode, exitStatus)
    }
    startOpened()
  }
  // The helper removed KEY already: hide it and release Foamy's copy as a
  // finished dismissal does. A dismissal of the same key under way does
  // this itself when it ends, also when it fails (the row is gone either
  // way): helperRemovedKeys records the confirmed removal for it.
  property var helperRemovedKeys: ({})
  function removedByHelper(key) {
    if (pendingRemovalKeys.indexOf(key) >= 0 || activeRemovalKeys.indexOf(key) >= 0) {
      helperRemovedKeys[key] = true
      return
    }
    if (removedKeys[key])
      return
    removedKeys[key] = true
    entries = visibleEntries(entries)
    unreadSource = visibleEntries(unreadSource)
    entriesReset()
    acknowledgeRemoved([key])
  }
  Process {
    id: openedProc
    property bool acknowledged: false
    property bool launched: false
    property string key: ""
    // The resolved source (tombstone source tag), like every store process.
    environment: root.storeEnvironment
    stdout: StdioCollector {
      id: openedOutput
    }
    onExited: function (exitCode, exitStatus) {
      if (!launched)
        return
      launched = false
      root.finishOpened(exitCode, exitStatus, openedOutput.text)
    }
    onRunningChanged: if (!running && launched) {
      launched = false
      root.finishOpened(1, 0, "")
    }
  }

  // `launched`: started and not finished yet. A command that can't start
  // (Quickshell emits no exited() then, only running -> false) ends like a
  // failed one, 127, and the error shows. After exited()
  // (which may start the next step) running -> false finds nothing launched.
  Process {
    id: focusProc
    property bool launched: false
    stdout: StdioCollector {
      id: focusOutput
    }
    stderr: StdioCollector {}
    onExited: function (exitCode, exitStatus) {
      if (!launched)
        return
      launched = false
      root.finishFocus(exitCode, exitStatus, focusOutput.text)
    }
    onRunningChanged: if (!running && launched) {
      launched = false
      root.finishFocus(127, 0, "")
    }
  }

  signal entryAdded(var entry)
  signal entriesReset

  // The one-shot store commands run without a whole-command deadline: a list
  // may first migrate a whole archive of images (store.rs normalize_archive),
  // and killing it would throw that work away. What could hang is the wait
  // for the store's file lock, and the helper bounds that: list, remove and
  // clear wait at most 40 s (REQUEST_LOCK_WAIT, native/src/store.rs), then
  // exit 1 with "notification store is busy", an ordinary failure here (the
  // dismissal or clear error, rows restored by the reload; a failed list
  // shows loadError until the next reload). seen takes no lock.
  function storeCommand(args) {
    return FoamyNative.command(root.pluginDir, root.helper, args)
  }

  // A failed read keeps rows that answer the same search: they are only
  // stale. Rows that answer another search, or none, would read as hits of
  // this one, so they go, and with them the page they said was not the last
  // (paging would otherwise repeat the failed read at once). A read for a
  // search the user has left decides nothing about the rows on screen: the
  // read for the present search is queued behind it (onSearchQueryChanged).
  function listFailed(message) {
    if (root.listQuery !== root.searchQuery)
      return
    root.loadError = message
    if (root.entriesQuery === root.listQuery)
      return
    root.hasMore = false
    root.entries = []
    root.entriesQuery = root.listQuery
    root.entriesReset()
  }

  function differsFrom(data) {
    return JSON.stringify(data) !== JSON.stringify(entries)
  }

  function load() {
    if (root.helperUnavailable)
      return
    if (listProc.running) {
      loadPending = true
      return
    }
    loadPending = false
    listRevision = archiveRevision
    listQuery = searchQuery
    listLoadCount++
    // One row past the page says whether there is more.
    listProc.command = root.storeCommand(["list", String(root.listLimit + 1), root.listQuery])
    listProc.launched = true
    listProc.running = true
  }

  function readSeen() {
    if (seenProc.running || root.helperUnavailable)
      return
    seenProc.superseded = false
    seenProc.command = root.storeCommand(["seen"])
    seenProc.launched = true
    seenProc.running = true
  }

  // Keep the newest requested stamp until a write succeeds. Only the persisted
  // stamp clears the badge. Reopening retries a failed write.
  property double seenPending: 0
  property string seenError: ""
  function markSeen() {
    seenPending = Math.max(seenPending, Date.now())
    if (!markProc.running && !root.helperUnavailable)
      startMarkSeen()
  }

  function startMarkSeen() {
    markProc.stamp = seenPending
    markProc.command = root.storeCommand(["seen", String(markProc.stamp)])
    markProc.launched = true
    markProc.running = true
  }

  function remove(key) {
    removeMany([key])
  }

  signal peerPreferencesChanged
  property var quietRemovalKeys: ({})

  function removeMany(keys, handledByPeer) {
    if (root.helperUnavailable) {
      removalError = FoamyNative.UNAVAILABLE_TEXT
      return false
    }
    var additions = new Set()
    for (var i = 0; i < keys.length; i++) {
      var key = String(keys[i] || "")
      if (key && !removedKeys[key])
        additions.add(key)
    }
    if (drainingRemovalCount + pendingRemovalKeys.length + additions.size > removeQueueLimit) {
      removalError = "Could not dismiss notifications. Try again."
      return false
    }
    if (additions.size === 0)
      return true
    if (activeRemovalKeys.length === 0 && pendingRemovalKeys.length === 0 && !openedProc.running && openedQueue.length === 0)
      removalError = ""
    // Admit the whole batch before marking any row as removed.
    additions.forEach(function (key) {
      removedKeys[key] = true
      if (handledByPeer)
        quietRemovalKeys[key] = true
    })
    pendingRemovalKeys = pendingRemovalKeys.concat(Array.from(additions))
    entries = visibleEntries(entries)
    unreadSource = visibleEntries(unreadSource)
    entriesReset()
    startRemoval()
    return true
  }

  function startRemoval() {
    if (removeProc.running || pendingRemovalKeys.length === 0 || root.helperUnavailable)
      return
    activeRemovalKeys = pendingRemovalKeys.slice(0, removeBatchSize)
    pendingRemovalKeys = pendingRemovalKeys.slice(removeBatchSize)
    removeProc.command = storeCommand(["remove"].concat(activeRemovalKeys))
    removeProc.launched = true
    removeProc.running = true
  }

  function finishRemoval(exitCode, exitStatus) {
    var settled = activeRemovalKeys
    var reloadFailed = false
    var gone = activeRemovalKeys.slice()
    if (exitCode !== 0 || exitStatus !== 0) {
      // A concurrent opened reply proves its row is gone even on failure.
      gone = activeRemovalKeys.filter(function (key) {
        return helperRemovedKeys[key]
      })
      if (!storeUnavailable(exitCode) && !root.helperUnavailable && gone.length < activeRemovalKeys.length) {
        removalError = "Could not dismiss notifications. Try again."
        console.warn("Notification dismissal failed:", removeErrors.text)
        reloadFailed = true
      }
    }
    // Another process can lose the helper while this batch is running.
    // Settle the queue with the confirmations we already received.
    if (root.helperUnavailable) {
      settled = activeRemovalKeys.concat(pendingRemovalKeys)
      gone = gone.concat(pendingRemovalKeys.filter(function (key) {
        return helperRemovedKeys[key]
      }))
      pendingRemovalKeys = []
      removalError = FoamyNative.UNAVAILABLE_TEXT
    }
    if (gone.length > 0)
      acknowledgeRemoved(gone)
    var confirmed = new Set(gone)
    settled.forEach(function (key) {
      if (!confirmed.has(key))
        delete removedKeys[key]
      delete quietRemovalKeys[key]
      delete helperRemovedKeys[key]
    })
    activeRemovalKeys = []
    if (reloadFailed)
      load()
    startRemoval()
  }

  // Keys gone from the archive: invalidate older list replies immediately.
  // The watcher acknowledges on its own ordered stdout after every row
  // emitted before this write; then their tombstones here retire.
  function acknowledgeRemoved(keys) {
    // Keep the manual acknowledgement through the older opened reply,
    // even when the watcher has already drained the tombstone.
    if (openedProc.launched && keys.indexOf(openedProc.key) >= 0)
      openedProc.acknowledged = true
    archiveRevision++
    if (watchProc.launched) {
      drainingRemovalBatches.push(keys)
      drainingRemovalCount += keys.length
      if (watchProc.running)
        watchProc.write("r")
    } else {
      for (let i = 0; i < keys.length; i++)
        delete removedKeys[keys[i]]
    }
    releaseNotificationActions(keys.filter(function (key) {
      return !quietRemovalKeys[key]
    }))
  }

  function retireRemovalBatches(all) {
    while (drainingRemovalBatches.length) {
      const batch = drainingRemovalBatches.shift()
      for (let i = 0; i < batch.length; i++)
        delete removedKeys[batch[i]]
      drainingRemovalCount -= batch.length
      if (!all)
        return
    }
  }

  Process {
    id: removeProc
    property bool launched: false
    // The resolved source (tombstone source tag) and limits, like every store process.
    environment: root.storeEnvironment
    stderr: StdioCollector {
      id: removeErrors
    }
    onExited: function (exitCode, exitStatus) {
      launched = false
      root.finishRemoval(exitCode, exitStatus)
    }
    onRunningChanged: if (!running && launched) {
      launched = false
      root.finishRemoval(1, 0)
    }
  }

  // Foamy releases callbacks and drops its own copies; we never delete its files.
  // Keys go to Foamy 100 at a time, one call in flight (FoamyPeerIpc runs at
  // most 8 CLI calls at once). Pending keys are kept, deduplicated and compacted
  // into full batches; the in-flight batch is removed only when Foamy answers
  // "ok", and a failed one is retried. These keys are already gone from the
  // archive, so no later prune would ask again. The bound (50,000 keys) is far
  // above the largest archive (10,000).
  property var releasePending: []
  property var releaseInFlight: []
  readonly property int releaseLimit: 50000
  function releaseNotificationActions(keys) {
    if (!foamySource)
      return
    var pending = releasePending.slice(), seen = ({})
    for (var p = 0; p < pending.length; p++)
      seen[pending[p]] = true
    for (var i = 0; i < keys.length; i++) {
      var key = String(keys[i] || "")
      if (!/^[0-9]+-[0-9]+$/.test(key) || seen[key])
        continue
      if (pending.length >= releaseLimit) {
        console.warn("Notification release queue is full; Foamy keeps", keys.length - i, "copies until its own history trim")
        break
      }
      seen[key] = true
      pending.push(key)
    }
    releasePending = pending
    pumpReleases()
  }
  function pumpReleases() {
    if (releaseInFlight.length || !releasePending.length || releaseRetry.running)
      return
    var batch = releasePending.slice(0, 100)
    releaseInFlight = batch
    peer.call("foamy.notifications", "releaseHistory", [batch.join(",")], function (ok, output) {
      if (ok && String(output).trim() === "ok") {
        var done = ({})
        for (var i = 0; i < batch.length; i++)
          done[batch[i]] = true
        root.releasePending = root.releasePending.filter(function (key) {
          return !done[key]
        })
        root.releaseInFlight = []
        root.pumpReleases()
      } else {
        root.releaseInFlight = []
        if (root.foamySource)
          releaseRetry.restart()
        else
          root.releasePending = []
      }
    })
  }
  Timer {
    id: releaseRetry
    interval: 5000
    onTriggered: {
      root.pumpReleases()
      root.pumpReleaseBefore()
    }
  }

  // Clear all's cutoff for Foamy, retried like key batches: Foamy answers
  // "busy" when its persistence queue refused the drop. Only the newest cutoff matters.
  property double releaseBeforeCut: 0
  property bool releaseBeforeBusy: false
  function releaseBefore(cut) {
    releaseBeforeCut = Math.max(releaseBeforeCut, Number(cut) || 0)
    pumpReleaseBefore()
  }
  function pumpReleaseBefore() {
    if (!releaseBeforeCut || releaseBeforeBusy || releaseRetry.running)
      return
    var cut = releaseBeforeCut
    releaseBeforeBusy = true
    peer.call("foamy.notifications", "releaseHistoryBefore", [String(cut)], function (ok, output) {
      root.releaseBeforeBusy = false
      if (ok && String(output).trim() === "ok") {
        // A newer Clear all may have arrived while this call was in flight: send it now.
        if (root.releaseBeforeCut === cut)
          root.releaseBeforeCut = 0
        else
          root.pumpReleaseBefore()
      } else if (root.foamySource)
        releaseRetry.restart()
      else
        root.releaseBeforeCut = 0
    })
  }

  // Ordinary plugins use the public IPC commands, not the bar-only service proxy.
  // The daemon changes DND and snooze for the session before its file save
  // completes. It publishes the disk result through preferences separately.
  property bool settingsPersistenceFailed: false
  property bool persistenceReading: false
  property bool persistenceAgain: false
  onPeerPreferencesChanged: refreshSettingsPersistence()
  function refreshSettingsPersistence() {
    if (sourceKind !== "foamy") {
      settingsPersistenceFailed = false
      return
    }
    if (persistenceReading) {
      persistenceAgain = true
      return
    }
    persistenceReading = true
    const generation = peerGeneration
    peer.call("foamy.notifications", "preferences", [], function (ok, output) {
      if (generation !== root.peerGeneration)
        return
      root.persistenceReading = false
      if (root.sourceKind !== "foamy")
        return
      // An event during this read needs a newer answer (including recovery).
      if (root.persistenceAgain) {
        root.persistenceAgain = false
        root.refreshSettingsPersistence()
        return
      }
      if (!ok || typeof output !== "string" || output.length > 65536)
        return
      try {
        const reply = JSON.parse(output)
        if (reply && reply.settings && typeof reply.settings === "object" && !Array.isArray(reply.settings)) {
          // Released peers omit the field. Never put peer text in the bar.
          if (reply.settingsPersistenceError === undefined || typeof reply.settingsPersistenceError === "string")
            root.settingsPersistenceFailed = !!reply.settingsPersistenceError
        }
      } catch (e) { /* Keep the last confirmed status until the next preferences read. */ }
    })
  }

  property bool doNotDisturb: false
  property bool dndKnown: false
  property string dndError: ""
  readonly property bool dndBusy: dndProc.running

  property bool snoozeAvailable: false
  readonly property bool snoozeBusy: snoozeProc.running
  property string snoozeError: ""

  // Capability, not version: stock 4.5-rc2 has no `snoozes`, so the menu is hidden there.
  function snoozeAll(minutes) {
    if (!snoozeAvailable || snoozeProc.running)
      return
    snoozeError = ""
    snoozeProc.minutes = minutes
    // Clear the old global timer before setting a new one.
    snoozeProc.command = ["omarchy-shell", "notifications", "unsnooze", minutes > 0 ? "*" : ""]
    snoozeProc.launched = true
    snoozeProc.running = true
  }
  function refreshSnooze() {
    if (snoozeProbe.running)
      return
    snoozeProbe.launched = true
    snoozeProbe.running = true
  }
  // `launched` as for focusProc: a command that can't start ends like a failed one.
  Process {
    id: snoozeProbe
    property bool launched: false
    command: ["omarchy-shell", "notifications", "snoozes"]
    stdout: StdioCollector {
      id: snoozeProbeOutput
    }
    stderr: StdioCollector {}
    onRunningChanged: if (!running && launched) {
      launched = false
      root.snoozeAvailable = false
    }
    onExited: function (code, status) {
      launched = false
      root.snoozeAvailable = false
      if (code !== 0 || status !== 0)
        return
      try {
        var value = JSON.parse(snoozeProbeOutput.text)
        root.snoozeAvailable = value !== null && typeof value === "object" && !Array.isArray(value)
      } catch (e) { /* No timed snooze (stock 4.5-rc2); its DND control remains available. */ }
    }
  }
  Process {
    id: snoozeProc
    property int minutes: 0
    property bool launched: false
    stdout: StdioCollector {
      id: snoozeOutput
    }
    stderr: StdioCollector {}
    onRunningChanged: if (!running && launched) {
      launched = false
      minutes = 0
      root.snoozeError = "Could not change notification snooze. Try again."
    }
    onExited: function (code, status) {
      launched = false
      var result = String(snoozeOutput.text).trim()
      if (code !== 0 || status !== 0 || !result || /not found|invalid|error|^no$|^full$/i.test(result)) {
        root.snoozeError = "Could not change notification snooze. Try again."
        return
      }
      if (minutes > 0) {
        command = ["omarchy-shell", "notifications", "snoozeAll", String(minutes)]
        minutes = 0
        launched = true
        running = true
      } else {
        root.refreshSettingsPersistence()
      }
      root.refreshDnd()
    }
  }

  function refreshDnd() {
    if (dndProc.running) {
      dndRefresh.restart()
      return
    }
    // isDnd exists on stock 4.5 and Foamy (4.5 has no dndState).
    dndProc.command = ["omarchy-shell", "notifications", "isDnd"]
    dndProc.launched = true
    dndProc.running = true
  }

  function toggleDnd() {
    if (dndProc.running)
      return
    // Toggle in the daemon so a concurrent external change cannot invert stale UI state.
    dndProc.command = ["omarchy-shell", "notifications", "toggleDnd"]
    dndProc.launched = true
    dndProc.running = true
  }

  function applyDndResult(exitCode, exitStatus, output) {
    var state = String(output || "").trim()
    if (exitCode === 0 && exitStatus === 0 && (state === "on" || state === "off")) {
      doNotDisturb = state === "on"
      dndKnown = true
      dndError = ""
      return
    }
    dndError = "Could not update notification silencing. Try again."
    console.warn("Notification silencing command failed:", exitCode, exitStatus)
  }

  // `launched` as for focusProc: a command that can't start shows the error.
  Process {
    id: dndProc
    property bool launched: false
    stdout: StdioCollector {
      id: dndOutput
    }
    stderr: StdioCollector {}
    onExited: function (exitCode, exitStatus) {
      launched = false
      root.applyDndResult(exitCode, exitStatus, dndOutput.text)
      if (command[2] === "toggleDnd" && !root.dndError)
        root.refreshSettingsPersistence()
      root.refreshSnooze()
    }
    onRunningChanged: if (!running && launched) {
      launched = false
      root.applyDndResult(127, 0, "")
      root.refreshSnooze()
    }
  }

  Timer {
    id: dndRefresh
    interval: 200
    onTriggered: root.refreshDnd()
  }

  // Detached, like remove and seed above it: a clear that arrives while the
  // previous one is still running used to return early and never happen, so
  // the list came back on the next sync and the button looked broken.
  // Clear all deletes the archived rows and images, then asks Foamy to drop its
  // copies up to the same moment (newer arrivals survive).
  function clearAll() {
    entries = []
    unreadSource = []
    entriesReset()
    // The cutoff is the moment of the click. A clear requested while one runs
    // runs afterwards with its own click-time cutoff (the latest request wins).
    var cut = String(Date.now())
    if (root.helperUnavailable)
      return
    if (clearProc.running) {
      clearPendingCut = cut
      return
    }
    clearProc.cut = cut
    clearProc.command = root.storeCommand(["clear", cut])
    clearProc.launched = true
    clearProc.running = true
  }
  property string clearPendingCut: ""
  function finishClear(code, status) {
    if (code === 0 && status === 0) {
      if (foamySource)
        releaseBefore(clearProc.cut)
    } else if (storeUnavailable(code)) {
      removalError = FoamyNative.UNAVAILABLE_TEXT
      clearPendingCut = ""
      return
    } else
      removalError = "Could not clear notifications. Try again."
    if (clearPendingCut) {
      clearProc.cut = clearPendingCut
      clearPendingCut = ""
      clearProc.command = storeCommand(["clear", clearProc.cut])
      clearProc.launched = true
      clearProc.running = true
      return
    }
    load()
  }
  Process {
    id: clearProc
    property bool launched: false
    property string cut: ""
    environment: root.storeEnvironment
    onExited: function (code, status) {
      launched = false
      root.finishClear(code, status)
    }
    onRunningChanged: if (!running && launched) {
      launched = false
      root.finishClear(1, 0)
    }
  }

  function absorb(line) {
    var entry
    try {
      entry = JSON.parse(line)
    } catch (e) {
      return
    }
    // Stopping the old watcher during a config change is an expected lifecycle event.
    if (root.sourceRestartPending && entry && entry.error === "notification watcher stopped")
      return
    if (entry && entry.ok === false) {
      root.loadError = String(entry.error || "Could not read notification history.")
      console.warn("Notification history:", root.loadError)
      return
    }
    if (entry && entry.event === "removalsDrained") {
      retireRemovalBatches(false)
      return
    }
    // The watcher sends one once its watches are up and the store is synced:
    // it started cleanly, so the next failure restarts it after 1 s again.
    if (entry && entry.event === "storeChanged") {
      root.watchBackoffMs = 1000
      archiveRevision++
      reloadArchive.restart()
      return
    }
    if (entry && entry.event === "dndChanged") {
      dndRefresh.restart()
      return
    }
    if (entry && entry.event === "seenChanged") {
      root.readSeen()
      return
    }
    if (entry && entry.event === "pruned") {
      root.releaseNotificationActions(entry.keys || [])
      return
    }
    // A missing source directory appeared: the watcher exits to be rebuilt with it.
    if (entry && entry.event === "rewatch") {
      root.sourceRestartPending = true
      return
    }
    if (!entry || !entry.key)
      return
    if (removedKeys[String(entry.key)])
      return
    // The unread badge follows the unfiltered newest page, search or not.
    absorbUnread(entry)
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].key !== entry.key)
        continue
      if (JSON.stringify(entries[i]) === JSON.stringify(entry))
        return
      archiveRevision++
      // Search rows are the store's matches, and only the store can say
      // whether the changed row still matches: read the search again.
      if (entriesQuery) {
        reloadArchive.restart()
        return
      }
      var updated = entries.slice()
      updated[i] = entry
      entries = updated
      entriesReset()
      return
    }
    archiveRevision++

    if (searchQuery || entriesQuery) {
      reloadArchive.restart()
      return
    }
    var next = [entry].concat(entries)
    if (next.length > listLimit) {
      next = next.slice(0, listLimit)
      hasMore = true
    }
    entries = next
    entryAdded(entry)
  }

  // Keep the unfiltered unread source current independently of the (possibly
  // filtered) list: replace an updated row in place, or add a new one on top.
  function absorbUnread(entry) {
    var source = unreadSource.slice()
    for (var i = 0; i < source.length; i++) {
      if (source[i].key !== entry.key)
        continue
      if (JSON.stringify(source[i]) === JSON.stringify(entry))
        return
      source[i] = entry
      unreadSource = source
      return
    }
    source.unshift(entry)
    unreadSource = source.length > listLimit ? source.slice(0, listLimit) : source
  }

  function visibleEntries(data) {
    return data.filter(function (entry) {
      return !root.removedKeys[String(entry.key)]
    })
  }

  property bool sourceRestartPending: false
  FileView {
    // The host always reads this path; it does not follow XDG_CONFIG_HOME.
    path: Quickshell.env("HOME") + "/.config/omarchy/shell.json"
    watchChanges: true
    printErrors: false
    onFileChanged: {
      reload()
      // A daemon switch must re-resolve the source without restarting the center.
      root.resolveSource()
    }
  }

  // Watcher restarts: 100 ms after a source or setting change
  // (sourceRestartPending). Otherwise they back off while it keeps failing (an
  // inotify limit, a store it can't create, a command that can't start): 1 s,
  // doubling to 60 s, and 1 s again once a run reports in (its first
  // storeChanged, see absorb) or lasted watchStableMs.
  property int watchBackoffMs: 1000
  readonly property int watchBackoffMaxMs: 60000
  readonly property int watchStableMs: 30000
  property double watchStartedAt: 0
  function scheduleWatchRestart(now) {
    if (!root.sourceRestartPending) {
      if (watchStartedAt > 0 && now - watchStartedAt >= watchStableMs)
        watchBackoffMs = 1000
      console.warn("Notification history watcher stopped; reconnecting")
    }
    watchStartedAt = 0
    restartWatch.interval = root.sourceRestartPending ? 100 : watchBackoffMs
    if (!root.sourceRestartPending)
      watchBackoffMs = Math.min(watchBackoffMs * 2, watchBackoffMaxMs)
    restartWatch.restart()
  }

  Process {
    id: watchProc
    // `launched` as for focusProc: a watcher that can't start is restarted too.
    property bool launched: false
    command: root.storeCommand(["watch", "--ack-removals"])
    stdinEnabled: true
    environment: root.storeEnvironment
    // Started once the source is resolved (Component.onCompleted).
    running: false
    stdout: SplitParser {
      onRead: function (line) {
        root.absorb(line)
      }
    }
    onStarted: root.watchStartedAt = Date.now()
    onExited: function (exitCode, exitStatus) {
      launched = false
      root.retireRemovalBatches(true)
      if (root.storeUnavailable(exitCode))
        return
      root.scheduleWatchRestart(Date.now())
    }
    onRunningChanged: if (!running && launched) {
      launched = false
      root.retireRemovalBatches(true)
      root.scheduleWatchRestart(Date.now())
    }
  }

  Timer {
    id: restartWatch
    interval: 30000
    onTriggered: {
      root.sourceRestartPending = false
      if (!watchProc.running && root.sourceKind && !root.helperUnavailable) {
        watchProc.launched = true
        watchProc.running = true
      }
    }
  }

  Timer {
    id: reloadArchive
    interval: 75
    onTriggered: root.load()
  }

  Process {
    id: listProc
    property bool launched: false
    environment: root.storeEnvironment
    onExited: function (exitCode, exitStatus) {
      launched = false
      if (root.storeUnavailable(exitCode))
        return
      if (exitCode !== 0 || exitStatus !== 0)
        root.listFailed("Could not refresh notification history. Reopen the center to retry.")
      if (root.loadPending)
        reloadArchive.restart()
    }
    onRunningChanged: if (!running && launched) {
      launched = false
      root.listFailed("Could not refresh notification history. Reopen the center to retry.")
      if (root.loadPending)
        reloadArchive.restart()
    }
    stdout: StdioCollector {
      onStreamFinished: {
        // A watcher event newer than this read wins; reconcile again after the read drains.
        if (root.listRevision !== root.archiveRevision || root.listQuery !== root.searchQuery) {
          root.loadPending = true
          reloadArchive.restart()
          return
        }
        var data
        try {
          data = JSON.parse(text)
        } catch (e) {
          root.listFailed("Invalid notification history response.")
          return
        }
        if (!Array.isArray(data)) {
          root.listFailed("Invalid notification history response.")
          return
        }
        root.loadError = ""
        root.hasMore = data.length > root.listLimit
        data = root.visibleEntries(data.slice(0, root.listLimit))
        if (!root.listQuery)
          root.unreadSource = data
        var wasLoaded = root.loaded
        var sameQuery = root.entriesQuery === root.listQuery
        root.loaded = true
        root.entriesQuery = root.listQuery
        if (wasLoaded && sameQuery && !root.differsFrom(data))
          return
        root.entries = data
        root.entriesReset()
      }
    }
  }

  function finishReadSeen(code, status) {
    if (seenProc.superseded)
      return
    var data
    try {
      data = JSON.parse(seenOutput.text)
    } catch (e) {
      data = null
    }
    if (code === 0 && status === 0 && data && data.ok === true && Number.isSafeInteger(data.seen) && data.seen >= 0) {
      lastSeen = data.seen
      if (!seenPending)
        seenError = ""
      return
    }
    // A read must leave a failed write visible until the user retries it.
    if (!seenPending || !seenError)
      seenError = "Could not read the last-seen time."
    storeUnavailable(code)
  }

  Process {
    id: seenProc
    property bool superseded: false
    property bool launched: false
    environment: root.storeEnvironment
    onExited: function (code, status) {
      launched = false
      root.finishReadSeen(code, status)
    }
    onRunningChanged: if (!running && launched) {
      launched = false
      root.finishReadSeen(1, 0)
    }
    stdout: StdioCollector {
      id: seenOutput
    }
  }

  function finishMarkSeen(code, status) {
    if (code === 0 && status === 0) {
      // A read already in flight may still deliver the previous disk value.
      seenProc.superseded = true
      root.lastSeen = markProc.stamp
      seenError = ""
      if (seenPending === markProc.stamp)
        seenPending = 0
    } else {
      seenError = "Could not mark notifications as read. Reopen the center to retry."
      if (storeUnavailable(code))
        return
    }
    // Try a newer request once. A failed final stamp waits for the next open.
    if (seenPending > markProc.stamp)
      startMarkSeen()
  }

  Process {
    id: markProc
    property bool launched: false
    property double stamp: 0
    environment: root.storeEnvironment
    onExited: function (code, status) {
      launched = false
      root.finishMarkSeen(code, status)
    }
    onRunningChanged: if (!running && launched) {
      launched = false
      root.finishMarkSeen(1, 0)
    }
  }

  Component.onCompleted: {
    Plugin.ServiceRegistry.instance = root
    readSeen()
    load()
    resolveSource()
    dndRefresh.restart()
  }

  Component.onDestruction: {
    // A retiring service must not clear its replacement during a reload.
    if (Plugin.ServiceRegistry.instance === root)
      Plugin.ServiceRegistry.instance = null
  }

  // Popup actions use public IPC because plugins cannot call each other's services.
  FoamyIpc {
    // The panel owns foamy.notification-center (open/close); the store needs a distinct target.
    target: "foamy.notification-center.store"
    function remove(keysCsv: string): string {
      var keys = keysCsv.split(",")
      if (!Array.isArray(keys) || keys.length > 100 || keys.some(function (key) {
        return typeof key !== "string" || !/^([0-9]+-[0-9]+|stock-[A-Za-z0-9_-]{1,120})$/.test(key)
      }))
        return "error: invalid keys"
      return root.removeMany(keys) ? "ok" : "busy"
    }
    // Foamy handled these (its journal is already durable): remove them durably
    // here too, without asking Foamy to release them again.
    function handled(keysCsv: string): string {
      var keys = keysCsv.split(",")
      if (!Array.isArray(keys) || keys.length > 100 || keys.some(function (key) {
        return typeof key !== "string" || !/^[0-9]+-[0-9]+$/.test(key)
      }))
        return "error: invalid keys"
      return root.removeMany(keys, true) ? "ok" : "busy"
    }
    // Foamy started, migrated or changed its settings: re-read over IPC.
    function peerChanged(what: string): string {
      if (what === "store")
        root.resolveSource()
      else if (what === "preferences")
        root.peerPreferencesChanged()
      else if (what === "actions")
        root.refreshLiveActions()
      else if (what === "approvals")
        root.refreshApprovedCommands()
      else
        return "error: unknown"
      return "ok"
    }
  }

  readonly property bool testIpcEnabled: Quickshell.env("FOAMY_NOTIFICATION_CENTER_TEST_IPC") === "1"

  FoamyIpc {
    target: "foamy.notification-center.test"
    enabled: root.testIpcEnabled

    function seed(count: int): string {
      Quickshell.execDetached(root.storeCommand(["seed", String(count > 0 ? count : 25)]))
      reloadAfterSeed.restart()
      return "seeding " + count
    }

    function clear(): string {
      root.clearAll()
      return "cleared"
    }

    function reload(): string {
      root.load()
      return "reloading"
    }

    function state(): string {
      return JSON.stringify({
        entries: root.entries.length,
        listLoads: root.listLoadCount,
        focusError: root.focusError,
        loadError: root.loadError,
        newest: root.entries.length > 0 ? root.entries[0].summary : "",
        unread: root.unread,
        hasCriticalUnread: root.hasCriticalUnread,
        watching: watchProc.running,
        loaded: root.loaded,
        lastSeen: root.lastSeen,
        doNotDisturb: root.doNotDisturb,
        dndKnown: root.dndKnown,
        dndBusy: root.dndBusy,
        dndError: root.dndError,
        source: root.sourceKind,
        hasMore: root.hasMore,
        listLimit: root.listLimit
      })
    }
  }

  Timer {
    id: reloadAfterSeed
    interval: 600
    onTriggered: root.load()
  }
}
