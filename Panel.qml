pragma ComponentBehavior: Bound
import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import qs.Ui as Ui

import "." as Plugin
import "Model.js" as Model
import "BrowserIdentity.js" as BrowserIdentity
import "Preferences.js" as Preferences
import "components"
import "kit"

// A notification center for Omarchy: everything you were sent, still there
// when you go back for it.
//
// The notification daemon writes every notification to disk (stock Omarchy
// under ~/.local/state/omarchy/notifications/, Foamy Notifications wherever its
// `storeInfo` IPC says). That is where these come from, read-only: nothing here
// writes to or deletes from those directories. What it is not is a history you can read: it holds ten
// files, deletes the eleventh, and deletes the icon it was keeping for it at
// the same time. Ten is the right number for a service whose job is replaying
// the toasts you just missed, and far too few for the question this panel
// exists to answer, which is "what did that say".
//
// So the store helper (`bin/<arch>/foamy-notification-center-helper`, built
// from `native/`) copies each file out of there the moment it lands, into an
// archive kept for as long as you asked for, icon and all. It
// follows the directory with inotify rather than polling it, so a notification
// is in the archive before its toast has finished appearing.
//
// Glyphs are \u escapes rather than literal characters, so the source survives
// editors and patches that mangle private-use codepoints.
Ui.Panel {
  id: root
  LayoutMirroring.enabled: FoamyI18n.rightToLeft
  LayoutMirroring.childrenInherit: true
  objectName: "notificationCenterPanel"

  function open() {
    preparePopup()
    // Build and lay out the list before mapping so the first frame has its final height.
    if (rowsDirty)
      rebuild(true)
    if (list)
      list.forceLayout()
    controller.show()
  }

  moduleName: "foamy.notification-center"
  // The popup, for the foamy-kit preview harness (preview/Preview.qml).
  readonly property alias popupPanel: popup
  ipcTarget: "foamy.notification-center"

  readonly property string omarchyPath: Quickshell.env("OMARCHY_PATH")

  readonly property color foreground: Commons.Color.popups.text
  readonly property color urgent: bar ? bar.urgent : Commons.Color.urgent
  // The foamy body font, as in every foamy popup.
  readonly property string fontFamily: FoamyStyle.fontFamily

  // ----------------------------------------------------------------- settings

  property var supersededCenterSave: null
  FoamyPrefsQueue {
    id: prefs
    bar: root.bar
    moduleName: root.moduleName
    fields: Preferences.centerFields
    settings: root.settings
    onSaved: {
      root.supersededCenterSave = null
      root.peerSaveError = ""
      root.peerLastFailed = null
    }
    onFailed: function (key, value) {
      if (prefs.lastFailed && prefs.lastFailed === root.supersededCenterSave) {
        root.supersededCenterSave = null
        prefs.dropPending(key)
        prefs.lastFailed = null
        prefs.error = ""
        return
      }
      root.preferenceFailed("center", key, value)
    }
  }

  readonly property int panelWidth: setting("panelWidth", 420)
  readonly property int listHeight: setting("listHeight", 0)
  readonly property string badge: setting("badge", "Dot")
  readonly property int keepDays: prefs.value("keepDays")
  readonly property int maxItems: prefs.value("maxItems")
  readonly property string clickAction: setting("clickAction", "Auto")
  readonly property bool compact: prefs.value("compact")
  readonly property bool useBrowserFavicons: prefs.value("useBrowserFavicons")
  readonly property string browserGrouping: prefs.value("browserGrouping")
  onBrowserGroupingChanged: {
    expandedGroups = ({})
    rebuild()
  }
  onUseBrowserFaviconsChanged: rebuild()
  readonly property bool showBody: setting("showBody", true)
  readonly property bool showPreview: prefs.value("showPreview")

  // ------------------------------------------------------------- the service
  //
  readonly property string language: FoamyI18n.language
  function tr(label, value) {
    return FoamyI18n.t(label, value)
  }

  readonly property bool dnd: store ? store.doNotDisturb : false
  readonly property string persistenceWarning: store && store.settingsPersistenceFailed ? tr("Silencing and snooze changes apply only to this session. Check the notification settings file and reload the service.") : ""
  function toggleDnd() {
    if (store)
      store.toggleDnd()
  }

  property bool editingSettings: false
  property var popupSettings: ({})
  property var popupPending: ({})
  readonly property var effectivePopupSettings: Object.assign({}, popupSettings, popupPending)
  property bool popupSettingsAvailable: false
  property bool popupSettingsLoading: false
  readonly property bool popupPluginInstalled: {
    var registry = bar && "pluginRegistry" in bar ? bar.pluginRegistry : null
    // Use the host's manifest registry so a stale settings entry cannot imply installation.
    return registry && registry.installedPlugins ? !!registry.installedPlugins["foamy.notifications"] : popupSettingsAvailable
  }
  // Foamy Notifications owns its settings: read and saved over its IPC, guarded
  // by a generation counter so stale peer replies cannot overwrite newer edits.
  property int popupGeneration: 0
  property var pendingPopupPreferences: ({})
  property var activePopupSave: null
  property string peerSaveError: ""
  property var peerLastFailed: null
  readonly property bool saving: prefs.saving || activePopupSave !== null
  readonly property var preferenceActive: prefs.current || activePopupSave
  readonly property string settingsError: prefs.error ? tr(prefs.error) : peerSaveError ? tr(peerSaveError) : persistenceWarning
  readonly property bool canRetrySettings: !saving && !prefs.busy && Object.keys(pendingPopupPreferences).length === 0 && (prefs.canRetry || peerLastFailed !== null)

  function retrySettingsSave() {
    if (prefs.canRetry) {
      prefs.retry()
      return
    }
    if (!peerLastFailed)
      return
    var retry = peerLastFailed
    peerLastFailed = null
    savePreference("popups", retry.key, retry.value)
  }

  function openSettings() {
    if (header)
      header.closeMenu()
    endSearch()
    editingSettings = true
    prefs.error = ""
    prefs.lastFailed = null
    peerSaveError = ""
    peerLastFailed = null
    reloadPopupPreferences()
    if (settingsPane)
      settingsPane.resetScroll()
    Qt.callLater(function () {
      if (root.opened && root.settingsPane)
        root.settingsPane.focusBack()
    })
  }
  function closeSettings() {
    editingSettings = false
    Qt.callLater(function () {
      if (root.opened && root.keyCatcher)
        root.keyCatcher.forceActiveFocus()
    })
  }
  function parsePopupPreferences(raw) {
    var result = JSON.parse(raw)
    if (!result || !result.settings || typeof result.settings !== "object")
      throw Error("Invalid settings response")
    if (result.saveError !== undefined && (typeof result.saveError !== "string" || result.saveError.length > 256))
      throw Error("Invalid save error")
    var values = {}
    Preferences.popupFields.forEach(function (field) {
      if (!Preferences.valid("popups", field.key, result.settings[field.key]))
        throw Error("Invalid popup setting")
      values[field.key] = result.settings[field.key]
    })
    if (result.settings.browserGrouping === "none")
      values.groupDuplicates = false
    return {
      settings: values,
      saving: !!result.saving,
      // A failed reload returns the last valid settings, even if they match the edit.
      current: result.error === undefined || result.error === "",
      saveError: result.saveError || ""
    }
  }
  function applyPopupPreferences(raw) {
    var parsed = parsePopupPreferences(raw)
    popupSettingsAvailable = true
    popupSettings = parsed.settings
    return parsed
  }
  function reloadPopupPreferences() {
    if (!editingSettings || popupSettingsLoading || activePopupSave !== null || Object.keys(pendingPopupPreferences).length > 0 || !store)
      return
    var gen = popupGeneration
    popupSettingsLoading = true
    peer.call("foamy.notifications", "preferences", [], function (ok, output) {
      root.popupSettingsLoading = false
      if (gen !== root.popupGeneration || root.activePopupSave !== null || Object.keys(root.pendingPopupPreferences).length > 0) {
        Qt.callLater(root.flushPopupPreferences)
        return
      }
      try {
        if (!ok)
          throw Error("Foamy Notifications is not answering")
        root.applyPopupPreferences(output)
      } catch (error) {
        root.popupSettingsAvailable = false
        root.popupSettings = ({})
      }
      Qt.callLater(root.flushPopupPreferences)
    })
  }
  function savePreference(scope, key, value) {
    if (scope === "center") {
      peerSaveError = ""
      peerLastFailed = null
      if (Preferences.valid("center", key, value))
        Plugin.ServiceRegistry.centerPreferenceEdited(moduleName, key)
      prefs.save(key, value)
      return
    }
    if (!Preferences.valid("popups", key, value)) {
      peerSaveError = "Invalid setting."
      preferenceFailed("popups", key, value)
      return
    }
    prefs.error = ""
    prefs.lastFailed = null
    peerSaveError = ""
    peerLastFailed = null
    Plugin.ServiceRegistry.popupPreferenceEdited(root, key)
    popupGeneration++
    var overlay = Object.assign({}, popupPending)
    overlay[key] = value
    popupPending = overlay
    var queued = Object.assign({}, pendingPopupPreferences)
    queued[key] = {
      scope: "popups",
      key: key,
      value: value
    }
    pendingPopupPreferences = queued
    flushPopupPreferences()
  }
  Connections {
    target: Plugin.ServiceRegistry
    function onCenterPreferenceEdited(moduleName, key) {
      if (moduleName !== root.moduleName)
        return
      if (prefs.lastFailed && prefs.lastFailed.key === key) {
        prefs.lastFailed = null
        prefs.error = ""
      }
      // finish() publishes the current attempt as lastFailed if the host rejects it.
      if (prefs.current && prefs.current.key === key)
        root.supersededCenterSave = prefs.current
      if (prefs.waiting.length)
        prefs.waiting = prefs.waiting.filter(item => item.key !== key)
    }
    function onPopupPreferenceEdited(panel, key) {
      if (panel === root)
        return
      if (root.peerLastFailed && root.peerLastFailed.key === key) {
        root.peerLastFailed = null
        root.peerSaveError = ""
      }
      if (root.activePopupSave && root.activePopupSave.key === key)
        root.activePopupSave.superseded = true
      if (Object.prototype.hasOwnProperty.call(root.pendingPopupPreferences, key)) {
        const pending = Object.assign({}, root.pendingPopupPreferences)
        delete pending[key]
        root.pendingPopupPreferences = pending
      }
      if (Object.prototype.hasOwnProperty.call(root.popupPending, key)) {
        const overlay = Object.assign({}, root.popupPending)
        delete overlay[key]
        root.popupPending = overlay
      }
    }
  }
  function flushPopupPreferences() {
    if (activePopupSave !== null || popupSettingsLoading)
      return
    var keys = Object.keys(pendingPopupPreferences)
    if (!keys.length)
      return
    var next = pendingPopupPreferences[keys[0]]
    var rest = Object.assign({}, pendingPopupPreferences)
    delete rest[keys[0]]
    pendingPopupPreferences = rest
    var gen = ++popupGeneration
    activePopupSave = {
      scope: "popups",
      key: next.key,
      value: next.value,
      gen: gen,
      phase: "sending"
    }
    // Leading space: on FoamyPeerIpc's CLI path `qs ipc` would split a JSON
    // array argument into a list (or read a negative number as an option).
    peer.call("foamy.notifications", "setPreference", [next.key, " " + JSON.stringify(next.value)], function (ok, output) {
      if (!root.activePopupSave || root.activePopupSave.gen !== gen)
        return
      const phase = root.activePopupSave.phase
      if (phase !== "sending" && phase !== "changed")
        throw new Error("Popup save acknowledgment while " + phase)
      if (!ok || String(output).trim() !== "saving") {
        root.finishPopupPreference(gen, false, null)
        return
      }
      // A change can arrive while the CLI acknowledgment is still in flight.
      root.activePopupSave.phase = "waiting"
      if (phase === "changed")
        root.checkPopupSave(gen)
    })
  }
  // A failed save: the field shows the stored value again and accepts the same
  // number as a fresh attempt ("Try again" must be able to retry it).
  signal preferenceFailed(string scope, string key, var value)
  function finishPopupPreference(gen, ok, nextSettings, error) {
    if (!activePopupSave || activePopupSave.gen !== gen)
      return
    var done = activePopupSave
    popupGeneration++
    activePopupSave = null
    if (nextSettings && !done.superseded) {
      popupSettingsAvailable = true
      popupSettings = nextSettings
    }
    // A newer edit owns this field and its Retry action, even if the first write failed.
    if (!Object.prototype.hasOwnProperty.call(pendingPopupPreferences, done.key)) {
      let overlay = Object.assign({}, popupPending)
      delete overlay[done.key]
      popupPending = overlay
      if (!ok && !done.superseded) {
        peerSaveError = error || "Could not save settings. Try again."
        peerLastFailed = {
          key: done.key,
          value: done.value
        }
        console.warn("Foamy Notification Center: settings save failed for popups", done.key)
        preferenceFailed("popups", done.key, done.value)
      }
    }
    Qt.callLater(function () {
      root.flushPopupPreferences()
      root.reloadPopupPreferences()
    })
  }
  function checkPopupSave(gen) {
    activePopupSave.phase = "checking"
    peer.call("foamy.notifications", "preferences", [], function (ok, output) {
      const save = root.activePopupSave
      if (!save || save.gen !== gen)
        return
      // Changes during this read supersede its snapshot. One fresh read
      // covers them all, even if the old reply matches or reports an error.
      if (save.phase === "recheck") {
        root.checkPopupSave(gen)
        return
      }
      save.phase = "waiting"
      var parsed = null
      try {
        parsed = ok ? root.parsePopupPreferences(output) : null
      } catch (e) {
        parsed = null
      }
      // The peer may signal idle before its configuration reload. Wait for
      // the matching value on a later change, up to the existing deadline.
      if (parsed && parsed.saving)
        return
      if (!parsed)
        root.finishPopupPreference(gen, false, null)
      else if (parsed.saveError)
        root.finishPopupPreference(gen, false, parsed.settings, parsed.saveError)
      else if (!parsed.current)
        root.finishPopupPreference(gen, false, null)
      else if (parsed.settings[save.key] === save.value)
        root.finishPopupPreference(gen, true, parsed.settings)
    })
  }
  Connections {
    target: root.store
    function onPeerPreferencesChanged() {
      var save = root.activePopupSave
      if (!save)
        root.reloadPopupPreferences()
      else if (save.phase === "waiting")
        root.checkPopupSave(save.gen)
      else if (save.phase === "sending")
        save.phase = "changed"
      else if (save.phase === "checking")
        save.phase = "recheck"
      else if (save.phase !== "changed" && save.phase !== "recheck")
        throw new Error("Popup preference change while " + save.phase)
    }
  }
  FoamyPeerIpc {
    id: peer
  }
  Timer {
    interval: 5000
    running: root.activePopupSave !== null
    onTriggered: {
      if (root.activePopupSave)
        root.finishPopupPreference(root.activePopupSave.gen, false, null)
    }
  }
  FileView {
    // The host always reads this path; it does not follow XDG_CONFIG_HOME.
    path: Quickshell.env("HOME") + "/.config/omarchy/shell.json"
    watchChanges: true
    printErrors: false
    onFileChanged: {
      reload()
      root.reloadPopupPreferences()
    }
  }

  // ------------------------------------------------------------- the store
  //
  // The archive is a shell service, not a child of this widget. Omarchy
  // builds a bar per monitor, and a Process in here would be one watcher
  // per screen: unread and clear would stick to whichever copy you clicked.
  readonly property var store: Plugin.ServiceRegistry.instance
  // A panel keeps its own message until this visit ends or its next action starts.
  property var actionVisit: ({})
  property var actionFeedback: null

  onStoreChanged: {
    actionFeedback = null
    // Let dependent bindings and the row model finish initializing first.
    Qt.callLater(function () {
      root.pushSettings()
      root.rebuild()
    })
  }

  function pushSettings() {
    if (!store)
      return
    store.keepDays = keepDays
    store.maxItems = maxItems
    store.showPreview = showPreview
  }

  onKeepDaysChanged: pushSettings()
  onMaxItemsChanged: pushSettings()
  onShowPreviewChanged: pushSettings()

  // Paging: the end of the list loads the next page (up to maxItems). Checked
  // on scroll and whenever the content, hasMore or a read changes: collapsed
  // stacks can fit a whole page in the viewport, where atYEnd never changes.
  function pageIfAtEnd() {
    if (opened && list && list.atYEnd && store && store.hasMore && !store.listing)
      store.loadMore()
  }

  Connections {
    target: root.store
    function onHasMoreChanged() {
      Qt.callLater(root.pageIfAtEnd)
    }
    function onListingChanged() {
      Qt.callLater(root.pageIfAtEnd)
    }
    function onEntryAdded(entry) {
      root.handleEntryAdded(entry)
    }
    function onEntriesReset() {
      root.rebuild()
    }
    function onBrowserIconsUpdated() {
      root.rebuild()
    }
  }

  // -------------------------------------------------------------------- state

  readonly property bool rowsCurrent: !!store && store.entriesQuery === store.searchQuery
  readonly property var entries: store ? store.entries : []
  property string filter: ""
  // What the rows are marked against. Opening the center makes everything in
  // it read, so marking against `lastSeen` would mean the list never once
  // shows you which of these you had not seen, because the marks would be gone by the
  // time it finished drawing. This holds the reading from the moment before
  // you opened it, which is the question you were asking.
  property double readMark: 0
  readonly property bool loaded: store ? store.loaded : false
  property bool searching: false
  // What row ages are measured against. A preview sets fixedNow to the mock
  // time its sample was written for, so renders do not drift with the date.
  property double fixedNow: 0
  function clockNow() {
    return fixedNow > 0 ? fixedNow : Date.now()
  }
  property double now: clockNow()
  onFixedNowChanged: now = clockNow()

  readonly property int unread: store ? store.unread : 0
  // More unread than the loaded page holds.
  readonly property bool unreadCapped: !!store && store.unreadCapped
  readonly property bool hasCriticalUnread: store ? store.hasCriticalUnread : false
  readonly property double lastSeen: store ? store.lastSeen : 0

  Timer {
    interval: 30000
    running: root.opened
    repeat: true
    triggeredOnStart: true
    onTriggered: root.now = root.clockNow()
  }

  function startSearch() {
    searching = true
    // The field covers the ⋯ button: a cursor there would sit on a control
    // that is hidden and takes no keys.
    cursorOnSettings = false
    Qt.callLater(function () {
      if (root.opened && root.searching && search)
        search.forceActiveFocus()
    })
  }

  function endSearch() {
    searching = false
    filter = ""
    if (store)
      store.searchQuery = ""
    if (search) {
      search.text = ""
      search.pasteError = ""
    }
    Qt.callLater(function () {
      if (root.opened && keyCatcher)
        keyCatcher.forceActiveFocus()
    })
  }

  Connections {
    target: root.store
    function onLastActionFeedbackChanged() {
      const feedback = root.store.lastActionFeedback
      if (feedback && feedback.visit === root.actionVisit)
        root.actionFeedback = feedback.message ? feedback : null
    }
    // One Service serves every monitor's panel: only the visit that started
    // the action closes, not another monitor's panel or a later visit.
    function onFocusCompleted(visit) {
      if (root.opened && root.actionVisit === visit)
        root.close()
    }
  }

  function remove(key) {
    if (store)
      store.remove(key)
  }

  function clearAll() {
    if (store)
      store.clearAll()
  }

  function handleEntryAdded(entry) {
    if (!entry || !entry.key)
      return
    if (root.opened && store) {
      store.markSeen()
      store.refreshLiveActions()
    }
    rebuild()
    if (root.opened && list && list.atYBeginning)
      Qt.callLater(function () {
        if (root.opened && list)
          list.positionViewAtBeginning()
      })
  }

  // ----------------------------------------------------------------- the list

  // The lazy popup body (null until the first open) and the parts of it the
  // panel drives.
  readonly property Item view: popup.bodyItem
  readonly property Item keyCatcher: view
  readonly property var list: view ? view.list : null
  readonly property var search: view ? view.search : null
  readonly property var header: view ? view.header : null
  readonly property var settingsPane: view ? view.settingsPane : null
  readonly property real listAvailableHeight: Math.max(Style.space(100), popup.usableCardHeight - popup.verticalContentInset - (view ? view.chromeHeight : Style.space(80)))
  property bool rowsDirty: true
  property var rows: []
  property var expandedGroups: ({})
  FoamyCursor {
    id: cursor
  }
  property int cursorIndex: -1
  // The single cursor: list rows, or the header's ⋯ button (Settings is in its
  // menu) above row 0. While searching, the search field covers that button
  // and the cursor stays on the rows.
  property bool cursorOnSettings: false
  property bool cursorDismiss: false
  property bool keyboardNavigation: false
  // Where a row or header last saw the pointer, in the window. Qt re-sends
  // hover when rows move under a still pointer (a keys-driven scroll), and
  // the row that arrives there reports the same place: that is no move, so
  // the keys keep the cursor. Only a changed place takes it.
  property point pointerScene: Qt.point(-1, -1)
  function pointerHovered(at) {
    if (at.x !== pointerScene.x || at.y !== pointerScene.y)
      keyboardNavigation = false
    pointerScene = at
  }

  function rebuild(forOpening) {
    // The archive and unread count stay live; display groups are needed only while open.
    if (!root.opened && forOpening !== true) {
      rowsDirty = true
      return
    }
    rowsDirty = false
    var focused = cursorIndex >= 0 && cursorIndex < rows.length ? rows[cursorIndex].id : ""
    var next = Model.stackRows(entries, expandedGroups, store ? store.entriesQuery : "", browserGrouping, BrowserIdentity)
    var index = next.findIndex(function (row) {
      return row.id === focused
    })
    var headers = next.filter(function (row) {
      return row.kind === "header"
    })
    headers.forEach(function (row) {
      row.group.favicon = root.useBrowserFavicons && store ? store.faviconSource(row.group.iconEntry) : ""
    })
    rows = next
    if (useBrowserFavicons && store)
      store.warmBrowserIcons(headers.map(function (row) {
        return row.group.iconEntry
      }).filter(Boolean))
    cursorIndex = index >= 0 ? index : Math.min(cursorIndex, rows.length - 1)
  }

  function toggleGroup(key) {
    var next = Object.assign(Object.create(null), expandedGroups)
    next[key] = !next[key]
    expandedGroups = next
    rebuild()
  }

  function removeGroup(group) {
    if (store)
      store.removeMany(group.entries.map(function (entry) {
        return entry.key
      }))
  }

  function moveCursor(dx, dy) {
    if (!rowsCurrent)
      return
    keyboardNavigation = true
    if (dy < 0 && cursorIndex <= 0 && !searching) {
      cursorOnSettings = true
      cursorIndex = -1
      cursorDismiss = false
      return
    }
    if (cursorOnSettings) {
      if (dy > 0 && rows.length > 0) {
        cursorOnSettings = false
        cursorIndex = 0
        cursorDismiss = false
      } else
        return
    } else if (rows.length === 0) {
      cursorOnSettings = !searching
      return
    } else if (dy) {
      cursorIndex = Math.max(0, Math.min(rows.length - 1, cursorIndex + dy))
      cursorDismiss = false
    } else {
      if (cursorIndex < 0)
        cursorIndex = 0
      cursorDismiss = FoamyI18n.rightToLeft ? dx < 0 : dx > 0
    }
    if (list)
      list.positionViewAtIndex(cursorIndex, ListView.Contain)
  }

  function activateCursor(removeOnly) {
    if (cursorOnSettings) {
      if (removeOnly)
        return
      // Settings lives in the ⋯ menu while the header overflows (always, with
      // search, clear and the menu); open it with the first entry selected.
      if (header && header.overflowing)
        header.openMenu(true)
      else
        openSettings()
      return
    }
    if (!rowsCurrent || cursorIndex < 0 || cursorIndex >= rows.length)
      return
    var row = rows[cursorIndex]
    if (removeOnly || cursorDismiss) {
      if (row.kind === "header")
        removeGroup(row.group)
      else
        remove(row.entry.key)
    } else if (row.kind === "header") {
      if (row.group.entries.length > 1)
        toggleGroup(row.group.key)
    } else {
      const card = cursorCard()
      if (card)
        activate(card.entry, card.live)
    }
  }

  // --------------------------------------------------------------- activating

  function activate(row, live) {
    if (!row || clickAction === "Nothing")
      return
    if (store)
      store.focusNotification(row, clickAction === "Auto", "", root.actionVisit, live)
  }

  // A button Foamy Notifications can still press (number keys on the cursor's row).
  function pressAction(row, index, live) {
    if (store)
      store.pressAction(row, index, root.actionVisit, live)
  }
  function cursorCard() {
    if (!rowsCurrent || cursorOnSettings || cursorIndex < 0 || cursorIndex >= rows.length || rows[cursorIndex].kind !== "message")
      return null
    var item = list ? list.itemAtIndex(cursorIndex) : null
    return item && !item.retired && item.rowId === rows[cursorIndex].id ? item.card : null
  }
  function pressCursorAction(index) {
    var card = cursorCard()
    if (card && card.actions[index])
      pressAction(card.entry, index, card.live)
  }

  // ---------------------------------------------------------------- lifecycle

  Component.onCompleted: pushSettings()

  onOpenedChanged: {
    // Action feedback belongs to this panel visit, not the persistent archive.
    if (actionFeedback && !actionFeedback.key && store && store.lastActionFeedback === actionFeedback)
      store.lastActionFeedback = null
    actionFeedback = null
    actionVisit = ({})
    if (!opened) {
      if (header)
        header.closeMenu()
      editingSettings = false
      searching = false
      filter = ""
      if (search) {
        search.text = ""
        search.pasteError = ""
      }
      return
    }
    now = clockNow()
    keyboardNavigation = false
    cursorOnSettings = false
    cursorIndex = -1
    cursorDismiss = false
    if (store)
      store.load()
    if (store)
      store.refreshLiveActions()
    readMark = lastSeen
    if (store)
      store.markSeen()
    if (rowsDirty)
      rebuild()
  }

  // --------------------------------------------------------------------- bar

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  BarIconButton {
    id: button
    anchors.left: parent.left
    anchors.top: parent.top
    anchors.bottom: parent.bottom
    bar: root.bar

    // A bell, and a bell with a line through it while notifications are
    // silenced. The second is the same glyph the shell's own DND indicator
    // uses, so the bar never shows two different pictures of one state.
    // U+F009B (bell-off) and U+F009A (bell), written as surrogate pairs so the
    // source survives editors that mangle private-use codepoints. The first is
    // the glyph the shell's own DND indicator uses, so the bar never shows two
    // different pictures of one state.
    text: root.dnd ? "\uDB80\uDC9B" : "\uDB80\uDC9A"
    dimmed: root.dnd && !root.persistenceWarning

    // The Highlight marker: no shape added beside the bell, the bell itself
    // recoloured. BarIconButton already draws its glyph in activeColor while
    // active, which is the same mechanism the bar's own indicators use to say
    // a thing wants you, so this is that state rather than a second drawing of
    // it. Accent instead of the inherited urgent, because unread mail is not
    // an emergency.
    active: root.persistenceWarning !== "" || root.badge === "Highlight" && root.unread > 0
    activeColor: root.persistenceWarning ? FoamyPalette.onSurface(FoamyPalette.error) : Commons.Color.accent
    tooltipText: {
      if (root.persistenceWarning)
        return root.persistenceWarning
      if (root.dnd)
        return root.unread > 0 ? root.tr("Silenced · %1 new", root.unread) : root.tr("Notifications silenced")
      if (root.unread === 1)
        return root.tr("1 new notification")
      if (root.unread > 1)
        return root.tr("%1 new notifications", root.unread)
      return root.tr("Notifications")
    }

    onPressed: function (b) {
      // Right-click silences without opening anything, because deciding you
      // want quiet and wanting to read the backlog are opposite impulses.
      if (b === Qt.RightButton) {
        root.toggleDnd()
        return
      }
      root.toggle()
    }
  }

  // Where the panel hangs from: a zero-width point far past the right edge of
  // any screen. Invisible, in the layout for nothing, and read only for its
  // position; see the anchor comment on the panel itself.
  Item {
    id: rightAnchor
    anchors.top: button.top
    anchors.bottom: button.bottom
    x: 1000000
    width: 1
    visible: false
  }

  // The Dot marker, drawn over the bell rather than beside it: a bar that
  // changes width every time a message arrives is a bar that twitches all day.
  Rectangle {
    id: dot
    visible: root.badge === "Dot" && root.unread > 0
    anchors.right: button.right
    anchors.rightMargin: Style.space(6)
    anchors.top: button.top
    anchors.topMargin: Style.space(10)
    width: Style.space(6)
    height: width
    radius: width / 2
    color: root.hasCriticalUnread ? root.urgent : Commons.Color.accent
  }

  Rectangle {
    id: countBadge
    visible: root.badge === "Count" && root.unread > 0
    anchors.right: button.right
    anchors.rightMargin: Style.space(1)
    anchors.top: button.top
    anchors.topMargin: Style.space(3)
    width: Math.max(countText.implicitWidth + Style.space(6), Style.space(12))
    height: Style.space(12)
    radius: height / 2
    color: Commons.Color.accent

    Text {
      id: countText
      textFormat: Text.PlainText
      anchors.centerIn: parent
      // Past ninety-nine the number has stopped being information and the
      // badge is only saying "a lot", which it can say in three characters.
      text: root.unread > 99 || root.unreadCapped ? FoamyI18n.number(Math.min(99, root.unread)) + "+" : FoamyI18n.number(root.unread)
      font.family: root.fontFamily
      font.pixelSize: Math.max(8, FoamyStyle.font.caption - Style.space(3))
      font.bold: true
      color: Commons.Color.background
    }
  }

  // ------------------------------------------------------------------- panel

  // Keep the controller alive; release only the view after close animations finish.
  property bool popupContentActive: false
  function preparePopup() {
    popupUnload.stop()
    popupContentActive = true
  }
  Connections {
    target: root
    function onOpenedChanged() {
      if (root.opened)
        root.preparePopup()
      else
        popupUnload.restart()
    }
  }
  Timer {
    id: popupUnload
    interval: 1000
    onTriggered: {
      if (!root.opened && !popup.visible) {
        root.popupContentActive = false
        root.rows = []
        root.expandedGroups = ({})
        root.cursorIndex = -1
        root.rowsDirty = true
      }
    }
  }
  // foamy-kit FoamyPopup: the stock qs.Ui.KeyboardPanel (so the full-screen
  // bar window places the card under the bar) with the foamy
  // surface. Its content is the lazy `body`, built on first open; the archive,
  // unread count and IPC live in Service.qml, outside it.
  FoamyPopup {
    id: popup
    objectName: "notificationCenterPopup"
    // Anchored to a point past the right edge of the screen rather than to the
    // bell. KeyboardPanel clamps its card inside the screen, so an anchor out
    // there always resolves to hard against the right edge, whatever the bar
    // has been rearranged into since.
    anchorItem: rightAnchor
    bar: root.bar
    owner: root
    open: root.opened
    focusTarget: root.editingSettings && root.settingsPane ? root.settingsPane.backTarget : bodyItem
    contentWidth: popup.fittedContentWidth(Style.space(root.panelWidth))
    contentHeight: Math.round(Math.min(Math.max(popup.verticalContentInset, Math.max(popup.bodyImplicitHeight, popup.menuReserve) + popup.verticalContentInset), popup.usableCardHeight))

    Behavior on contentHeight {
      enabled: root.opened
      NumberAnimation {
        duration: FoamyMotion.slider
        easing.type: Easing.OutCubic
      }
    }

    // The host's own geometry: on 4.5 the stock KeyboardPanel measures the bar
    // strip, not the full-screen bar window.
    readonly property real usableCardHeight: availableCardHeight

    body: Component {
      PanelKeyCatcher {
        id: keyCatcher
        objectName: "notificationCenterView"
        // Reached from Panel functions through root.view.
        property alias list: listLoader.item
        property alias search: search
        property alias header: header
        property alias settingsPane: settingsPane
        // keyCatcher.header and keyCatcher.search, not the bare ids: each id
        // shadows the alias property of its name, and qmllint flags a bare use.
        readonly property real chromeHeight: keyCatcher.header.height + (errorLine.visible ? errorLine.implicitHeight + content.spacing : 0) + content.spacing + Style.space(10)
        implicitHeight: root.editingSettings ? settingsPane.implicitHeight : content.implicitHeight + Style.space(10)
        // While the search field or a menu has the keys, or Settings is open, this stands aside.
        blocked: keyCatcher.search.inputActiveFocus || root.editingSettings || keyCatcher.header.menuOpen
        onCloseRequested: root.searching ? root.endSearch() : root.close()
        onMoveRequested: function (dx, dy) {
          root.moveCursor(dx, dy)
        }
        onActivateRequested: root.activateCursor(false)
        onDeleteRequested: root.activateCursor(true)
        onTabRequested: function (direction) {
          root.switchPanel(direction)
        }
        onTextKey: function (text, modifiers) {
          if (!cursor.plain(modifiers))
            return
          // "/" searches, "s" opens Settings and 1–9 press the cursor row's
          // buttons; no other key starts anything, so the panel never swallows
          // what you were typing underneath.
          if (text === "/")
            root.startSearch()
          else if (text === "s")
            root.openSettings()
          else if (/^[1-9]$/.test(text))
            root.pressCursorAction(Number(text) - 1)
        }

        Column {
          id: content
          visible: !root.editingSettings
          width: parent.width
          spacing: Style.space(8)

          // ------------------------------------------------------ header
          // The foamy hero band, title only: bell, "Notifications", total, then
          // search and clear all; silence, snooze and Settings (last) are in
          // the kit's ⋯ overflow menu (at most three buttons on the top right).
          // Search opens the band's field over the title row and the buttons,
          // so the list under the band stays where it is.
          FoamyHeroBand {
            id: header
            objectName: "notificationCenterHeader"
            width: parent.width
            iconName: root.dnd ? "bell-off" : "bell"
            title: root.tr("Notifications")
            meta: root.entries.length ? FoamyI18n.tn("%1 notifications", root.entries.length) : ""
            // The band places and sizes the field, and keeps it inert while closed.
            field: SafeTextField {
              id: search
              objectName: "notificationSearch"
              placeholderText: root.tr("Search")
              translate: root.tr
              onTextChanged: {
                root.filter = text
                if (root.store)
                  root.store.searchQuery = text.trim().slice(0, 256)
              }
              // An empty search closes when the field loses the keys (a click
              // elsewhere, Down or Enter). The field covers the search button,
              // so a click elsewhere is how the pointer closes it. The edit's
              // end, not the focus change: the field's own context menu takes
              // the focus too, and its Paste needs the field open.
              onEditingFinished: if (!inputActiveFocus && root.searching && text === "")
                root.endSearch()
              onKeyPressed: function (event) {
                if (event.key === Qt.Key_Escape) {
                  event.accepted = true
                  root.endSearch()
                } else if (event.key === Qt.Key_Down) {
                  event.accepted = true
                  if (!root.rowsCurrent)
                    return
                  keyCatcher.forceActiveFocus()
                  root.cursorIndex = -1
                  root.moveCursor(0, 1)
                }
              }
              // Keep the query while handing keyboard navigation to its results.
              onAccepted: {
                if (!root.rowsCurrent)
                  return
                keyCatcher.forceActiveFocus()
                root.cursorIndex = -1
                root.moveCursor(0, 1)
              }
            }
            fieldOrigin: searchAction
            fieldOpen: root.searching
            // The ⋯ button is the cursor stop above row 0 (Settings is in its menu).
            // The keys own the cursor only while keyboardNavigation is on, so a
            // pointer click that opens the menu keeps the pointer's look.
            menuHasCursor: root.keyboardNavigation && root.cursorOnSettings
            settingsHasCursor: root.keyboardNavigation && root.cursorOnSettings
            cursorByKeys: root.keyboardNavigation
            onSettingsClicked: root.openSettings()
            onSettingsHovered: function (hovered) {
              if (hovered)
                root.keyboardNavigation = false
            }
            onMenuHovered: function (hovered) {
              if (hovered)
                root.keyboardNavigation = false
            }
            trailing: [
              FoamyAction {
                id: searchAction
                objectName: "notificationSearchButton"
                iconName: "search"
                tooltipText: root.tr("Search notifications  ( / )")
                foreground: FoamyPalette.secondaryText
                onHoveredChanged: if (hovered)
                  root.keyboardNavigation = false
                onClicked: root.startSearch()
              },
              FoamyAction {
                objectName: "clearAllNotifications"
                iconName: "trash"
                destructive: true
                tooltipText: root.tr("Clear all notifications")
                foreground: FoamyPalette.secondaryText
                actionEnabled: root.entries.length > 0
                onHoveredChanged: if (hovered)
                  root.keyboardNavigation = false
                onClicked: root.clearAll()
              }
            ]
            menuItems: [
              FoamyMenuItem {
                objectName: "notificationMute"
                text: root.dnd ? root.tr("Allow notifications") : root.tr("Silence notifications")
                iconName: root.dnd ? "bell-ring" : "bell-off"
                enabled: !!root.store && !root.store.dndBusy
                onTriggered: root.toggleDnd()
              },
              FoamyMenuItem {
                objectName: "notificationSnooze"
                text: root.tr("Snooze notifications")
                iconName: "alarm-clock"
                // Hidden, not disabled, where the daemon has no timed snooze (stock 4.5-rc2).
                visible: !!root.store && root.store.snoozeAvailable
                enabled: visible && !root.store.snoozeBusy
                FoamyMenuItem {
                  objectName: "notificationSnooze30"
                  text: root.tr("30 minutes")
                  iconName: "clock"
                  onTriggered: root.store.snoozeAll(30)
                }
                FoamyMenuItem {
                  objectName: "notificationSnooze60"
                  text: root.tr("1 hour")
                  iconName: "clock"
                  onTriggered: root.store.snoozeAll(60)
                }
                FoamyMenuItem {
                  objectName: "notificationSnooze240"
                  text: root.tr("4 hours")
                  iconName: "clock"
                  onTriggered: root.store.snoozeAll(240)
                }
                FoamyMenuItem {
                  objectName: "notificationSnoozeResume"
                  text: root.tr("Resume snoozed notifications")
                  iconName: "bell-ring"
                  onTriggered: root.store.snoozeAll(0)
                }
              }
            ]
          }

          Text {
            id: errorLine
            objectName: "notificationError"
            x: FoamyStyle.padding
            width: parent.width - FoamyStyle.padding * 2
            textFormat: Text.PlainText
            readonly property string errorText: keyCatcher.search.pasteError ? root.tr(keyCatcher.search.pasteError) : (root.store ? root.tr(root.store.snoozeError || root.store.dndError || (root.actionFeedback && !root.actionFeedback.key && root.actionFeedback.message) || root.store.loadError || root.store.removalError || root.store.seenError) : "") || root.persistenceWarning
            text: errorText
            visible: text !== ""
            color: FoamyPalette.onSurface(FoamyPalette.error)
            font.family: root.fontFamily
            font.pixelSize: FoamyStyle.font.bodySmall
            wrapMode: Text.WordWrap
            Accessible.role: Accessible.AlertMessage
          }

          // ------------------------------------------------------ list
          Loader {
            id: listLoader
            width: parent.width
            active: true
            visible: root.rowsCurrent && (root.rows.length > 0 || (root.list && root.list.contentHeight > 0))
            // Keep the lightweight list; detach its model to release delegates after fade-out.
            sourceComponent: Component {
              NotificationList {
                id: list
                width: parent.width
                // Construct only visible rows when restoring the detached model.
                cacheBuffer: 0
                // Paging (root.pageIfAtEnd): reaching the end, or content that
                // already fits, loads the next page.
                onAtYEndChanged: Qt.callLater(root.pageIfAtEnd)
                onContentHeightChanged: Qt.callLater(root.pageIfAtEnd)
                scrollbarWidth: Style.space(6)
                scrollbarInset: Style.space(2)
                // The flattened model keeps expanded stacks within the same virtualized list.
                readonly property int cap: root.listHeight > 0 ? Math.min(Style.space(root.listHeight), root.listAvailableHeight) : root.listAvailableHeight

                implicitHeight: Math.min(Math.max(contentHeight, root.rows.length > 0 ? Style.space(100) : 0), cap)
                visible: root.rows.length > 0 || contentHeight > 0
                rows: root.rows
                contentActive: root.popupContentActive
                animateChanges: root.opened
                entranceDistance: Style.space(8)
                spacing: 0

                delegate: Item {
                  id: delegateRoot
                  readonly property alias card: rowLoader.item
                  required property string rowId
                  // Qt can deliver removal after the source map has already advanced.
                  property var retainedData: null
                  property var modelData: list.rowsById[rowId] || retainedData
                  onModelDataChanged: if (modelData)
                    retainedData = modelData
                  required property int index
                  property real entranceOffset: 0
                  property bool retired: false
                  enabled: !retired
                  transform: Translate {
                    y: delegateRoot.entranceOffset
                  }
                  ListView.delayRemove: root.popupContentActive && exitMotion.running
                  ListView.onRemove: {
                    // An invisible window does not advance row exit animations.
                    if (!root.popupContentActive)
                      return
                    // Freeze departing content until Qt finishes its removal transition.
                    modelData = modelData
                    retired = true
                    entranceMotion.stop()
                    exitMotion.start()
                  }
                  // Called by the list's add transition: a 180 ms fade with a lift.
                  function enter(distance) {
                    entranceLift.from = distance
                    entranceMotion.restart()
                  }
                  ParallelAnimation {
                    id: entranceMotion
                    NumberAnimation {
                      target: delegateRoot
                      property: "opacity"
                      from: 0
                      to: 1
                      duration: FoamyMotion.duration(180)
                      easing.type: Easing.OutCubic
                    }
                    NumberAnimation {
                      id: entranceLift
                      target: delegateRoot
                      property: "entranceOffset"
                      to: 0
                      duration: FoamyMotion.duration(180)
                      easing.type: Easing.OutCubic
                    }
                  }
                  SequentialAnimation {
                    id: exitMotion
                    NumberAnimation {
                      target: delegateRoot
                      property: "opacity"
                      to: 0
                      duration: FoamyMotion.duration(120)
                      easing.type: Easing.OutCubic
                    }
                    // Let ListView lay out the shrinking space, including its scroll extent.
                    NumberAnimation {
                      target: delegateRoot
                      property: "height"
                      to: 0
                      duration: FoamyMotion.duration(140)
                      easing.type: Easing.OutCubic
                    }
                  }
                  width: list.width
                  height: rowLoader.implicitHeight

                  Loader {
                    id: rowLoader
                    // ListView positions delegates; inset their content instead of the delegate itself.
                    x: Style.space(14)
                    width: parent.width - Style.space(28)
                    sourceComponent: delegateRoot.modelData.kind === "header" ? headerDelegate : messageDelegate
                  }
                  Component {
                    id: headerDelegate
                    NotificationStackHeader {
                      compact: root.compact
                      group: delegateRoot.modelData.group
                      expanded: delegateRoot.modelData.expanded
                      language: root.language
                      now: root.now
                      readMark: root.readMark
                      foreground: root.foreground
                      fontFamily: root.fontFamily
                      hasCursor: root.keyboardNavigation && root.cursorIndex === delegateRoot.index
                      dismissHasCursor: hasCursor && root.cursorDismiss
                      onPointerUsed: root.keyboardNavigation = false
                      onPointerHovered: function (scenePosition) {
                        root.pointerHovered(scenePosition)
                      }
                      onToggleRequested: root.toggleGroup(group.key)
                      onRemoveRequested: root.removeGroup(group)
                    }
                  }
                  Component {
                    id: messageDelegate
                    NotificationRow {
                      compact: root.compact
                      entry: delegateRoot.modelData.entry
                      first: delegateRoot.modelData.first
                      last: delegateRoot.modelData.last
                      layered: delegateRoot.modelData.layered
                      expanded: delegateRoot.modelData.expanded
                      groupCritical: delegateRoot.modelData.group.critical
                      language: root.language
                      now: root.now
                      showBody: root.showBody
                      showPreview: root.showPreview
                      foreground: root.foreground
                      fontFamily: root.fontFamily
                      hasCursor: root.keyboardNavigation && root.cursorIndex === delegateRoot.index
                      dismissHasCursor: hasCursor && root.cursorDismiss
                      onPointerUsed: root.keyboardNavigation = false
                      onPointerHovered: function (scenePosition) {
                        root.pointerHovered(scenePosition)
                      }
                      live: Model.matchingActions(entry, root.store ? root.store.liveActions[entry.key] : null)
                      actions: entry.fileAction === "screenshot-buttons" ? [root.tr("Open"), root.tr("Edit")] : live ? live.labels : []
                      actionError: root.actionFeedback && root.actionFeedback.key === entry.key && root.actionFeedback.revision === (entry.revision || "") ? root.tr(root.actionFeedback.message) : ""
                      actionsEnabled: !!root.store && !root.store.pressingAction
                      onClicked: function (row, owner) {
                        root.activate(row, owner)
                      }
                      onActionRequested: function (row, index, owner) {
                        root.pressAction(row, index, owner)
                      }
                      onRemoveRequested: root.remove(entry.key)
                    }
                  }
                }
              }
            }
          }

          // --------------------------------------------------------- empty

          Text {
            textFormat: Text.PlainText
            x: FoamyStyle.padding
            width: parent.width - FoamyStyle.padding * 2
            // A read error above says the list is not known, so this line
            // must not also call it empty.
            visible: (!root.rowsCurrent || (root.rows.length === 0 && (!root.list || root.list.contentHeight <= 0))) && !(root.store && root.store.loadError)
            horizontalAlignment: Text.AlignHCenter
            topPadding: Style.space(22)
            bottomPadding: Style.space(22)
            text: !root.loaded || !root.rowsCurrent ? root.tr("Reading the archive…") : root.filter !== "" ? root.tr("Nothing matches “%1”", root.filter) : root.tr("Nothing has come in yet")
            wrapMode: Text.WordWrap
            font.family: root.fontFamily
            font.pixelSize: FoamyStyle.font.bodySmall
            color: FoamyPalette.mutedText
          }
        }

        FoamySettingsPage {
          id: settingsPane
          objectName: "notificationSettingsPane"
          visible: root.editingSettings
          width: parent.width
          height: Math.min(implicitHeight, Math.max(Style.space(100), popup.usableCardHeight - popup.verticalContentInset))
          maxHeight: Math.max(Style.space(100), popup.usableCardHeight - popup.verticalContentInset)
          saving: root.saving
          error: root.settingsError
          retryable: root.canRetrySettings
          onRetry: root.retrySettingsSave()
          onBack: root.closeSettings()
          SettingsPane {
            id: settingsFields
            width: parent.width
            settings: prefs.effectiveSettings
            popupSettings: root.effectivePopupSettings
            centerQueue: prefs
            popupInstalled: root.popupPluginInstalled
            popupAvailable: root.popupPluginInstalled && root.popupSettingsAvailable
            loading: root.popupSettingsLoading
            page: settingsPane
            onSave: function (scope, key, value) {
              root.savePreference(scope, key, value)
            }
            Connections {
              target: root
              function onPreferenceFailed(scope, key, value) {
                settingsFields.saveFailed(scope, key, value)
              }
            }
          }
        }
      }
    }
  }
}
