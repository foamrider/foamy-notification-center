pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls as Controls
import QtQuick.Effects
import QtQuick.Layouts
import qs.Commons
import qs.Commons as Commons
// Not "Translations": 4.5 qs.Commons has a Translations type, and the clash breaks loading.
import "../Translations.js" as CenterText
import "../kit"
import "../Markup.js" as Markup

Item {
  id: root
  required property var entry
  property bool last: false
  property bool first: false
  property bool layered: false
  property bool expanded: false
  property bool groupCritical: false
  property bool hasCursor: false
  property bool dismissHasCursor: false
  property bool compact: false
  property bool showBody: true
  property bool showPreview: true
  property double now: 0
  property string language: "en"
  property color foreground: Commons.Color.foreground
  property string fontFamily: FoamyStyle.fontFamily
  // Labels of the buttons Foamy Notifications can still press (untrusted text).
  property var live: null
  property var actions: []
  readonly property var target: ({
      entry: entry,
      live: live
    })
  property bool actionsEnabled: true
  property string actionError: ""
  signal clicked(var row, var owner)
  signal actionRequested(var row, int index, var owner)
  signal removeRequested
  // A click: the pointer takes the cursor from the keys.
  signal pointerUsed
  // The pointer over the row, at `scenePosition` in the window; the panel
  // decides whether it moved (see Panel.pointerHovered).
  signal pointerHovered(point scenePosition)

  readonly property bool critical: Number(entry.urgency) === 2
  readonly property real verticalPadding: Style.space(compact ? 8 : 12)
  readonly property real cardHeight: texts.implicitHeight + verticalPadding * 2 + (footer.visible ? footer.implicitHeight : 0) + feedbackSpace
  readonly property real feedbackSpace: feedback.visible ? feedback.implicitHeight + Style.space(16) : 0
  readonly property bool hasPreview: showPreview && String(entry.preview || "") !== "" && previewImage.status !== Image.Error
  implicitHeight: cardHeight + (last ? Style.space(layered ? 24 : 14) : 0)

  // Sender-controlled markup must never load resources from notification text.
  // Stock 4.5 Markup.oneLine semantics: entities decoded, markup dropped, literal text kept.
  function plain(value) {
    return Markup.oneLine(value)
  }

  Rectangle {
    visible: root.last && root.layered
    x: Style.space(14)
    y: root.cardHeight - Style.space(6)
    width: parent.width - Style.space(28)
    height: Style.space(16)
    radius: FoamyStyle.radius
    color: Commons.Color.popups.background
    border.width: 1
    border.color: Util.alpha(root.foreground, 0.18)
  }
  Rectangle {
    visible: root.last && root.layered
    x: Style.space(7)
    y: root.cardHeight - Style.space(8)
    width: parent.width - Style.space(14)
    height: Style.space(13)
    radius: FoamyStyle.radius
    color: Qt.tint(Commons.Color.popups.background, Util.alpha(root.foreground, 0.04))
    border.width: 1
    border.color: Util.alpha(root.foreground, 0.18)
  }
  Item {
    id: card
    width: parent.width
    height: root.cardHeight
    HoverHandler {
      id: hover
      onHoveredChanged: if (hovered)
        root.pointerHovered(point.scenePosition)
      onPointChanged: if (hovered)
        root.pointerHovered(point.scenePosition)
    }
    StackFrame {
      id: frame
      anchors.fill: parent
      last: root.last
      critical: root.groupCritical
      foreground: root.foreground
      fill: root.critical ? frame.criticalFill : frame.rowFill
    }
    Rectangle {
      visible: !root.first
      anchors.left: parent.left
      anchors.leftMargin: root.groupCritical ? Style.space(3) : 1
      anchors.right: parent.right
      anchors.rightMargin: 1
      height: 1
      color: Util.alpha(root.foreground, 0.12)
    }
    Rectangle {
      anchors.fill: parent
      anchors.margins: Style.space(3)
      color: "transparent"
      border.width: root.hasCursor && !root.dismissHasCursor ? 1 : 0
      border.color: Commons.Color.accent
      radius: FoamyStyle.radius
    }
    MouseArea {
      property var pressedTarget: null
      onPressed: pressedTarget = root.target
      onCanceled: pressedTarget = null
      anchors.fill: parent
      cursorShape: Qt.PointingHandCursor
      acceptedButtons: Qt.LeftButton | Qt.RightButton
      onClicked: function (mouse) {
        root.pointerUsed()
        if (mouse.button === Qt.RightButton)
          root.removeRequested()
        else
          root.clicked(pressedTarget.entry, pressedTarget.live)
        pressedTarget = null
      }
    }
    Column {
      id: texts
      objectName: "notificationRowText"
      anchors.left: parent.left
      anchors.leftMargin: Style.space(13)
      anchors.right: parent.right
      // Reserve the dismiss hit area for every text line and mirror it with the card.
      anchors.rightMargin: Style.space(13) + (dismiss.visible ? Style.space(28) : 0)
      y: root.verticalPadding
      spacing: Style.space(4)
      Text {
        visible: root.expanded
        width: parent.width
        elide: Text.ElideRight
        textFormat: Text.PlainText
        text: CenterText.relativeTime(Number(root.entry.timestamp || 0), root.now, FoamyI18n.t)
        color: Util.alpha(root.foreground, 0.6)
        font.family: root.fontFamily
        font.pixelSize: FoamyStyle.font.bodySmall
      }
      Text {
        width: parent.width
        textFormat: Text.PlainText
        text: root.plain(root.entry.summary)
        elide: Text.ElideRight
        maximumLineCount: 1
        color: root.foreground
        font.family: root.fontFamily
        font.pixelSize: FoamyStyle.font.title
        font.weight: Font.DemiBold
      }
      Text {
        width: parent.width
        visible: root.showBody && text !== ""
        textFormat: Text.PlainText
        text: root.plain(root.entry.body)
        wrapMode: Text.WordWrap
        elide: Text.ElideRight
        maximumLineCount: 2
        color: Util.alpha(root.foreground, 0.75)
        font.family: root.fontFamily
        font.pixelSize: FoamyStyle.font.title
      }
      Image {
        id: previewImage
        width: parent.width
        height: root.hasPreview ? Math.min(width * 9 / 16, Style.space(104)) : 0
        visible: root.hasPreview
        clip: true
        source: root.showPreview ? String(root.entry.preview || "") : ""
        // The helper normalizes both sides to at most 720 px. Decode at that
        // native size and let the item crop even the narrowest portrait.
        fillMode: Image.PreserveAspectCrop
        asynchronous: true
        layer.enabled: GraphicsInfo.api !== GraphicsInfo.Software
        layer.effect: MultiEffect {
          maskEnabled: true
          maskSource: previewMask
          maskThresholdMin: 0.5
          maskSpreadAtMin: 1.0
        }
      }
    }
    // The popup's footer: two buttons a row, an odd last one filling its row.
    GridLayout {
      id: footer
      objectName: "notificationRowActions"
      readonly property var slots: root.actions.map((label, index) => label ? index : -1).filter(index => index >= 0)
      visible: slots.length > 0
      anchors.left: parent.left
      anchors.leftMargin: root.groupCritical ? Style.space(3) : 1
      anchors.right: parent.right
      anchors.rightMargin: 1
      anchors.bottom: parent.bottom
      anchors.bottomMargin: 1 + root.feedbackSpace
      columns: Math.min(2, slots.length)
      columnSpacing: 0
      rowSpacing: 0
      uniformCellWidths: true
      Repeater {
        model: root.actions.length
        Controls.AbstractButton {
          id: actionButton
          required property int index
          readonly property int visibleIndex: footer.slots.indexOf(index)
          readonly property string label: root.actions[index] || ""
          property var pressedTarget: null
          onPressed: pressedTarget = root.target
          onCanceled: pressedTarget = null
          objectName: "notificationRowAction"
          visible: visibleIndex >= 0
          Layout.fillWidth: true
          Layout.minimumWidth: 0
          Layout.preferredWidth: 1
          Layout.columnSpan: visibleIndex === footer.slots.length - 1 && visibleIndex % 2 === 0 ? footer.columns : 1
          // With the keyboard cursor on the row, the number key that presses it leads the label.
          text: root.hasCursor && index < 9 ? FoamyI18n.number(index + 1) + "  " + label : label
          enabled: root.actionsEnabled
          hoverEnabled: true
          implicitHeight: Math.max(Style.space(32), actionLabel.implicitHeight + Style.space(12))
          Accessible.name: label
          onClicked: {
            root.pointerUsed()
            const target = pressedTarget || root.target
            pressedTarget = null
            root.actionRequested(target.entry, index, target.live)
          }
          background: Rectangle {
            color: frame.actionFillFor(actionButton.hovered)
            Rectangle {
              anchors.top: parent.top
              width: parent.width
              height: 1
              color: Util.alpha(root.foreground, 0.12)
            }
            Rectangle {
              visible: actionButton.visibleIndex % 2 === 1
              anchors.left: parent.left
              width: 1
              height: parent.height
              color: Util.alpha(root.foreground, 0.12)
            }
          }
          contentItem: Text {
            id: actionLabel
            text: actionButton.text
            // Sender labels are plain text, never markup.
            textFormat: Text.PlainText
            color: root.foreground
            font.family: root.fontFamily
            font.pixelSize: FoamyStyle.font.bodySmall
            horizontalAlignment: Text.AlignHCenter
            verticalAlignment: Text.AlignVCenter
            wrapMode: Text.Wrap
            maximumLineCount: 2
            elide: Text.ElideRight
          }
        }
      }
    }
    Text {
      id: feedback
      objectName: "notificationActionError"
      anchors.left: parent.left
      anchors.right: parent.right
      anchors.bottom: parent.bottom
      anchors.leftMargin: Style.space(13)
      anchors.rightMargin: Style.space(13)
      anchors.bottomMargin: Style.space(8)
      visible: text !== ""
      text: root.actionError
      textFormat: Text.PlainText
      wrapMode: Text.Wrap
      color: FoamyPalette.onSurface(FoamyPalette.error, frame.fill)
      font.family: root.fontFamily
      font.pixelSize: FoamyStyle.font.bodySmall
      Accessible.role: Accessible.AlertMessage
    }
    Rectangle {
      id: previewMask
      width: previewImage.width
      height: previewImage.height
      radius: FoamyStyle.radius
      color: "black"
      visible: false
      layer.enabled: GraphicsInfo.api !== GraphicsInfo.Software
    }
    FoamyAction {
      id: dismiss
      objectName: "notificationRowDismiss"
      anchors.right: parent.right
      anchors.rightMargin: Style.space(8)
      y: root.verticalPadding - Style.space(3)
      // Kept while hovered: the pointer hides the keys' cursor that showed
      // it on a closed stack, and a click must still dismiss.
      visible: root.expanded || root.dismissHasCursor || hovered
      opacity: hover.hovered || root.hasCursor ? 1 : 0
      iconName: "x"
      tooltipText: FoamyI18n.t("Dismiss notification")
      foreground: root.foreground
      hasCursor: root.dismissHasCursor
      // Only the keys put the cursor here (the pointer hides it): the keys' border.
      cursorByKeys: true
      // The pointer can reach the button without entering the row anew.
      onHoveredChanged: if (hovered)
        root.pointerHovered(hover.point.scenePosition)
      onClicked: {
        root.pointerUsed()
        root.removeRequested()
      }
    }
  }
}
