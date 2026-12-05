pragma ComponentBehavior: Bound
// foamy-kit 0.19.1 462c71c792a55ddeb85d17ab516e0850994edfab4c9ccb942a867d390812755c — do not edit; change foamy-kit and run sync
import QtQuick
import QtQuick.Controls as Controls
import Quickshell
import qs.Commons
import qs.Commons as Commons
import qs.Ui

// The spin box owns its caret and selection. FoamyNumberField owns parsing,
// stepping, the draft's commit policy and the caller's bound model value.
Item {
  id: input

  required property real from
  required property real to
  required property real stepSize
  required property real currentValue
  property real value: 0
  property bool initialized: false
  signal setNumber(real number)
  signal stepNumber(int direction)
  signal keyPressed(var event)
  signal textEdited
  signal accepted
  signal editingFinished

  property string text: ""
  required property int maximumLength
  readonly property int limit: Math.max(0, Math.min(32767, maximumLength))
  property bool hasCursor: false
  property bool cursorByKeys: false
  property int horizontalAlignment: Text.AlignLeft
  readonly property bool foamyNumberInput: true
  readonly property alias inputActiveFocus: input.activeFocus
  property alias font: digits.font
  readonly property alias background: surface
  property alias clipboardScript: clipboard.clipboardScript
  readonly property alias pasteRunning: clipboard.busy
  property string pasteError: ""
  // Optional callback on the complete candidate after the size check. Return
  // an English diagnostic key to refuse it, or an empty string to accept.
  property var validatePaste: null
  property int cursorPosition: 0
  property int anchor: 0
  readonly property int selectionStart: Math.min(anchor, cursorPosition)
  readonly property int selectionEnd: Math.max(anchor, cursorPosition)
  readonly property string selectedText: text.slice(selectionStart, selectionEnd)
  property var past: []
  property var future: []
  property bool editingText: false
  property bool finishAfterMenu: false

  implicitHeight: FoamyStyle.controlHeight
  activeFocusOnTab: true
  Accessible.role: Accessible.SpinBox
  Accessible.focusable: true
  Accessible.onIncreaseAction: if (visible && enabled)
    stepNumber(1)
  Accessible.onDecreaseAction: if (visible && enabled)
    stepNumber(-1)
  Component.onCompleted: {
    value = currentValue
    initialized = true
    if (text.length > limit)
      text = text.slice(0, cutAt(text, limit))
    move(text.length, false)
  }
  onCurrentValueChanged: value = currentValue
  // AT-SPI writes Value directly. Reflect the validated result even when
  // the caller refused a write or still owns a newer bound model value.
  onValueChanged: if (initialized && value !== currentValue) {
    if (visible && enabled && Number.isFinite(value) && value >= from && value <= to)
      setNumber(value)
    value = currentValue
  }

  function focusInput() {
    forceActiveFocus()
  }
  // End the previous owner's edit even when both owners display the same value.
  function resetEdit(newText: string) {
    clipboard.cancel()
    text = newText
    past = []
    future = []
    pasteError = ""
    move(text.length, false)
  }
  function select(start: int, end: int) {
    clipboard.cancel()
    anchor = Math.max(0, Math.min(text.length, start))
    cursorPosition = Math.max(0, Math.min(text.length, end))
  }
  function selectAll() {
    select(0, text.length)
  }
  function move(position: int, extend: bool) {
    select(extend ? anchor : position, position)
  }
  function snapshot() {
    return [text, anchor, cursorPosition]
  }
  function restore(state) {
    editingText = true
    text = state[0]
    editingText = false
    select(state[1], state[2])
    pasteError = ""
    textEdited()
  }
  function replaceSelection(part: string) {
    const first = selectionStart
    const last = selectionEnd
    const end = cutAt(part, Math.max(0, limit - text.length + last - first))
    if (first === last && !end)
      return
    past = past.slice(-31).concat([snapshot()])
    future = []
    const caret = first + end
    restore([text.slice(0, first) + part.slice(0, end) + text.slice(last), caret, caret])
  }
  function cutAt(source: string, count: int): int {
    const end = Math.min(source.length, count)
    return end > 0 && end < source.length && /[\uD800-\uDBFF]/.test(source.charAt(end - 1)) ? end - 1 : end
  }
  function undoEdit(redo: bool) {
    const source = redo ? future : past
    if (!source.length)
      return
    if (redo) {
      past = past.concat([snapshot()])
      future = source.slice(0, -1)
    } else {
      future = future.concat([snapshot()])
      past = source.slice(0, -1)
    }
    restore(source[source.length - 1])
  }
  function copy(cut: bool) {
    if (selectedText.length) {
      Quickshell.clipboardText = selectedText
      if (cut)
        replaceSelection("")
    }
  }
  function publishSelection(keyboard: bool) {
    if (Qt.platform.pluginName === "wayland")
      FoamyShared.primarySelection.offer(selectedText, keyboard)
  }
  function requestPaste(primary: bool) {
    if (enabled && visible && activeFocus && !clipboard.busy) {
      pasteError = ""
      clipboard.start(primary)
    }
  }

  // A programmatic replacement ends the old undo history. Navigation,
  // replacement and focus loss all invalidate an outstanding paste.
  onTextChanged: {
    if (!initialized)
      return
    if (text.length > limit) {
      text = text.slice(0, cutAt(text, limit))
      return
    }
    clipboard.cancel()
    pasteError = ""
    if (!editingText) {
      past = []
      future = []
      move(text.length, false)
    }
  }
  onLimitChanged: if (initialized && text.length > limit)
    text = text.slice(0, cutAt(text, limit))
  onAnchorChanged: clipboard.cancel()
  onCursorPositionChanged: clipboard.cancel()
  onEnabledChanged: if (!enabled)
    clipboard.cancel()
  onVisibleChanged: if (!visible) {
    clipboard.cancel()
    pasteError = ""
    const held = activeFocus || editMenu.visible
    editMenu.close()
    focus = false
    if (held)
      focusHome(parent)
  }
  function focusHome(ancestor) {
    for (let item = ancestor; item; item = item.parent) {
      if ("foamyKeyHome" in item && item.foamyKeyHome && item.foamyKeyHome.visible) {
        item.foamyKeyHome.forceActiveFocus()
        break
      }
    }
  }
  onActiveFocusChanged: {
    if (activeFocus)
      finishAfterMenu = false
    else {
      clipboard.cancel()
      if (editMenu.visible)
        finishAfterMenu = true
      else
        editingFinished()
    }
  }

  Keys.onPressed: function (event) {
    // These keys settle the draft even when its displayed text stays equal.
    // Edits, selection changes, focus loss and owner resets cancel at their source.
    if ([Qt.Key_Escape, Qt.Key_Enter, Qt.Key_Return, Qt.Key_Up, Qt.Key_Down].includes(event.key))
      clipboard.cancel()
    event.accepted = false
    keyPressed(event)
    if (event.accepted)
      return
    const shift = (event.modifiers & Qt.ShiftModifier) !== 0
    const ctrl = (event.modifiers & Qt.ControlModifier) !== 0
    const key = event.key
    if (event.matches(StandardKey.Paste))
      requestPaste(false)
    else if (event.matches(StandardKey.Copy) || event.matches(StandardKey.Cut))
      copy(event.matches(StandardKey.Cut))
    else if (event.matches(StandardKey.Undo) || event.matches(StandardKey.Redo))
      undoEdit(event.matches(StandardKey.Redo))
    else if (event.matches(StandardKey.SelectAll)) {
      selectAll()
      publishSelection(true)
    } else if (key === Qt.Key_Return || key === Qt.Key_Enter)
      accepted()
    else if (key === Qt.Key_Home || key === Qt.Key_End)
      move(key === Qt.Key_Home ? 0 : text.length, shift)
    else if (key === Qt.Key_Left || key === Qt.Key_Right) {
      const left = key === Qt.Key_Left
      if (ctrl)
        move(left ? 0 : text.length, shift)
      else if (!shift && anchor !== cursorPosition)
        move(left ? selectionStart : selectionEnd, false)
      else
        move(cursorPosition + (left ? -1 : 1), shift)
    } else if (key === Qt.Key_Backspace || key === Qt.Key_Delete) {
      if (anchor === cursorPosition)
        move(key === Qt.Key_Backspace ? (ctrl ? 0 : cursorPosition - 1) : (ctrl ? text.length : cursorPosition + 1), true)
      replaceSelection("")
    } else if (!(event.modifiers & (Qt.ControlModifier | Qt.MetaModifier | Qt.AltModifier)) && event.text && !/[\x00-\x1f\x7f]/.test(event.text))
      replaceSelection(event.text)
    else
      return
    if (shift && [Qt.Key_Home, Qt.Key_End, Qt.Key_Left, Qt.Key_Right].includes(key))
      publishSelection(true)
    event.accepted = true
  }

  BorderSurface {
    id: surface
    anchors.fill: parent
    readonly property bool hot: pointer.containsMouse || input.hasCursor
    color: Style.controlFill(input.activeFocus, hot, Commons.Color.foreground, Commons.Color.accent)
    borderSpec: !input.activeFocus && input.hasCursor && input.cursorByKeys ? {
      color: Commons.Color.accent,
      widths: Border.controlWidths("hover-cursor"),
      gradient: {
        enabled: false,
        colors: [],
        angle: 0
      }
    } : Border.controlSpec(input.activeFocus ? "focus" : (hot ? "hover-cursor" : "normal"), Commons.Color.foreground, Commons.Color.accent)
    radius: FoamyStyle.radius
  }

  Item {
    id: viewport
    x: FoamyStyle.controlPaddingX + Border.left(surface.borderSpec)
    width: Math.max(0, parent.width - x - FoamyStyle.controlPaddingX - Border.right(surface.borderSpec))
    height: parent.height
    clip: true
    FontMetrics {
      id: metrics
      font: digits.font
    }
    Text {
      id: digits
      objectName: "foamyNumberDigits"
      textFormat: Text.PlainText
      text: input.text
      color: Commons.Color.foreground
      font.family: FoamyStyle.fontFamily
      font.pixelSize: FoamyStyle.font.body
      anchors.verticalCenter: parent.verticalCenter
      readonly property bool alignRight: (input.horizontalAlignment === Text.AlignRight) !== input.LayoutMirroring.enabled
      x: width < viewport.width ? (alignRight ? Math.max(0, viewport.width - width - 1) : 0) : Math.max(viewport.width - width - 1, Math.min(0, viewport.width - caretX - 1))
      readonly property real caretX: metrics.advanceWidth(input.text.slice(0, input.cursorPosition))
      Accessible.ignored: true
      Rectangle {
        objectName: "foamyNumberSelection"
        z: -1
        visible: (input.activeFocus || editMenu.visible) && input.selectionStart !== input.selectionEnd
        x: metrics.advanceWidth(input.text.slice(0, input.selectionStart))
        width: metrics.advanceWidth(input.text.slice(0, input.selectionEnd)) - x
        height: parent.height
        color: Style.selectionFillFor(Commons.Color.foreground, Commons.Color.accent)
      }
      Rectangle {
        visible: input.activeFocus && input.selectionStart === input.selectionEnd
        x: digits.caretX
        width: 1
        height: parent.height
        color: Commons.Color.foreground
      }
    }
  }
  MouseArea {
    id: pointer
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.IBeamCursor
    acceptedButtons: Qt.LeftButton | Qt.MiddleButton
    function position(at: real): int {
      const local = at - viewport.x - digits.x
      let left = 0
      let right = input.text.length
      while (left < right) {
        const mid = (left + right) >> 1
        const x0 = metrics.advanceWidth(input.text.slice(0, mid))
        const x1 = metrics.advanceWidth(input.text.slice(0, mid + 1))
        if (local < (x0 + x1) / 2)
          right = mid
        else
          left = mid + 1
      }
      return left
    }
    onPressed: function (mouse) {
      input.forceActiveFocus(Qt.MouseFocusReason)
      input.move(position(mouse.x), mouse.button === Qt.LeftButton && (mouse.modifiers & Qt.ShiftModifier) !== 0)
    }
    onPositionChanged: function (mouse) {
      if (pressedButtons & Qt.LeftButton)
        input.move(position(mouse.x), true)
    }
    onDoubleClicked: input.selectAll()
    onReleased: function (mouse) {
      if (mouse.button === Qt.LeftButton)
        input.publishSelection(false)
    }
    onClicked: function (mouse) {
      if (mouse.button === Qt.MiddleButton)
        input.requestPaste(true)
    }
  }
  FoamyClipboard {
    id: clipboard
    onRead: function (fragment) {
      // A clipped numeric prefix can be a different, valid setting.
      if (input.text.length - (input.selectionEnd - input.selectionStart) + fragment.length > input.limit) {
        input.pasteError = "Clipboard text is too large or contains invalid characters."
        return
      }
      if (input.validatePaste) {
        input.pasteError = input.validatePaste(input.text.slice(0, input.selectionStart) + fragment + input.text.slice(input.selectionEnd))
        if (input.pasteError)
          return
      }
      input.replaceSelection(fragment)
    }
    onFailed: message => input.pasteError = message
  }

  Controls.ContextMenu.menu: Controls.Menu {
    id: editMenu
    onClosed: if (input.finishAfterMenu) {
      input.finishAfterMenu = false
      if (!input.activeFocus)
        input.editingFinished()
    }
    Controls.MenuItem {
      text: FoamyI18n.t("Undo")
      enabled: input.past.length > 0
      onTriggered: input.undoEdit(false)
    }
    Controls.MenuItem {
      text: FoamyI18n.t("Redo")
      enabled: input.future.length > 0
      onTriggered: input.undoEdit(true)
    }
    Controls.MenuSeparator {}
    Controls.MenuItem {
      text: FoamyI18n.t("Cut")
      enabled: input.selectedText.length > 0
      onTriggered: input.copy(true)
    }
    Controls.MenuItem {
      text: FoamyI18n.t("Copy")
      enabled: input.selectedText.length > 0
      onTriggered: input.copy(false)
    }
    Controls.MenuItem {
      text: FoamyI18n.t("Paste")
      enabled: !clipboard.busy
      onTriggered: {
        editMenu.close()
        if (input.visible) {
          input.focusInput()
          input.requestPaste(false)
        }
      }
    }
    Controls.MenuItem {
      text: FoamyI18n.t("Select all")
      onTriggered: {
        input.selectAll()
        input.publishSelection(false)
      }
    }
  }
}
