import QtQuick
import Quickshell
import qs.Commons
import qs.Commons as Commons
import qs.Ui as Ui
// Not "Translations": 4.5 qs.Commons has a Translations type, and the clash breaks loading.
import "../Translations.js" as CenterText
import "../kit"

Item {
  id: root
  required property var group
  property bool compact: false
  property bool expanded: false
  property bool hasCursor: false
  property bool dismissHasCursor: false
  property double now: 0
  property string language: "en"
  property double readMark: 0
  property color foreground: Commons.Color.foreground
  property string fontFamily: FoamyStyle.fontFamily
  signal toggleRequested
  signal removeRequested
  // A click: the pointer takes the cursor from the keys.
  signal pointerUsed
  // The pointer over the header, at `scenePosition` in the window; the
  // panel decides whether it moved (see Panel.pointerHovered).
  signal pointerHovered(point scenePosition)

  implicitHeight: Math.max(avatar.height, labels.implicitHeight, metadata.implicitHeight, dismiss.height) + Style.space(root.compact ? 8 : 20)
  readonly property bool expandable: group.entries.length > 1
  readonly property string storeImages: "file://" + (Quickshell.env("XDG_STATE_HOME") || Quickshell.env("HOME") + "/.local/state") + "/omarchy-notification-center/images/"
  readonly property string iconSource: {
    var value = String(group.appIcon || "")
    if (!value)
      return ""
    // Only the archive's own normalized images or a theme icon name; never a
    // provider URL or an arbitrary path from a (tampered) archive.
    if (value.indexOf(root.storeImages) === 0 && value.indexOf("/..") < 0)
      return value
    return /^[A-Za-z0-9_.-]+$/.test(value) ? Quickshell.iconPath(value, true) : ""
  }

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
    first: true
    critical: root.group.critical
    foreground: root.foreground
    fill: frame.headerFill
  }
  Rectangle {
    anchors.fill: headingMouse
    color: "transparent"
    border.width: root.hasCursor && !root.dismissHasCursor ? 1 : 0
    border.color: Commons.Color.accent
    radius: FoamyStyle.radius
  }
  MouseArea {
    id: headingMouse
    anchors.fill: parent
    anchors.rightMargin: dismiss.width + dismiss.anchors.rightMargin
    cursorShape: root.expandable ? Qt.PointingHandCursor : Qt.ArrowCursor
    onClicked: {
      root.pointerUsed()
      if (root.expandable)
        root.toggleRequested()
    }
  }
  Item {
    id: avatar
    anchors.left: parent.left
    anchors.leftMargin: Style.space(13) + 1
    anchors.verticalCenter: parent.verticalCenter
    width: Style.space(root.compact ? 14 : 22)
    height: width
    clip: true
    Image {
      id: appIcon
      objectName: "notificationAppIcon"
      anchors.fill: parent
      source: root.iconSource
      sourceSize.width: width * 2
      sourceSize.height: height * 2
      fillMode: Image.PreserveAspectFit
      asynchronous: true
      visible: status === Image.Ready && faviconIcon.status !== Image.Ready
    }
    Image {
      id: faviconIcon
      objectName: "notificationFavicon"
      anchors.fill: parent
      source: String(root.group.favicon || "").indexOf("file://") === 0 ? root.group.favicon : ""
      sourceSize.width: width * 2
      sourceSize.height: height * 2
      fillMode: Image.PreserveAspectFit
      asynchronous: true
      visible: status === Image.Ready
    }
    Text {
      anchors.centerIn: parent
      visible: appIcon.status !== Image.Ready && faviconIcon.status !== Image.Ready
      textFormat: Text.PlainText
      text: root.group.glyph || "\u{f009a}"
      maximumLineCount: 1
      color: root.group.critical ? FoamyPalette.onSurface(Commons.Color.urgent, frame.headerFill) : Commons.Color.accent
      font.family: FoamyStyle.monoFamily
      font.pixelSize: FoamyStyle.font.title
    }
  }
  Text {
    id: labels
    anchors.left: avatar.right
    anchors.leftMargin: Style.space(8)
    anchors.right: metadata.left
    anchors.rightMargin: Style.space(8)
    anchors.verticalCenter: parent.verticalCenter
    textFormat: Text.PlainText
    text: root.group.app === "Unknown app" ? FoamyI18n.t("Unknown app") : (root.group.label || root.group.app)
    elide: Text.ElideRight
    maximumLineCount: 1
    color: root.foreground
    font.family: root.fontFamily
    font.pixelSize: FoamyStyle.font.body
  }
  Row {
    id: metadata
    anchors.right: dismiss.left
    anchors.rightMargin: Style.space(8)
    anchors.verticalCenter: parent.verticalCenter
    spacing: Style.space(8)
    Rectangle {
      anchors.verticalCenter: parent.verticalCenter
      visible: root.group.timestamp > root.readMark
      width: Style.space(4)
      height: width
      radius: width / 2
      color: Commons.Color.accent
    }
    Text {
      textFormat: Text.PlainText
      visible: root.group.entries.length > 1
      text: "· " + FoamyI18n.number(root.group.entries.length)
      maximumLineCount: 1
      color: Util.alpha(root.foreground, 0.65)
      font.family: root.fontFamily
      font.pixelSize: FoamyStyle.font.bodySmall
    }
    Text {
      objectName: "notificationStackTime"
      textFormat: Text.PlainText
      text: CenterText.relativeTime(root.group.timestamp, root.now, FoamyI18n.t)
      maximumLineCount: 1
      color: Util.alpha(root.foreground, 0.65)
      font.family: root.fontFamily
      font.pixelSize: FoamyStyle.font.bodySmall
    }
  }
  FoamyAction {
    id: dismiss
    objectName: "notificationStackDismiss"
    anchors.right: parent.right
    anchors.rightMargin: Style.space(9) + 1
    anchors.verticalCenter: parent.verticalCenter
    width: Style.space(24)
    height: width
    iconName: ""
    Ui.OpticalGlyph {
      anchors.fill: parent
      text: "×"
      color: Util.alpha(root.foreground, 0.7)
      fontFamily: root.fontFamily
      fontSize: FoamyStyle.font.title
      paintedSize: Style.space(8)
      Accessible.ignored: true
    }
    hasCursor: root.dismissHasCursor
    // Only the keys put the cursor here (the pointer hides it): the keys' border.
    cursorByKeys: true
    // The pointer can reach the button without entering the header anew.
    onHoveredChanged: if (hovered)
      root.pointerHovered(hover.point.scenePosition)
    tooltipText: FoamyI18n.t(root.group.entries.length === 1 ? "Dismiss 1 notification" : "Dismiss %1 notifications", root.group.entries.length)
    onClicked: {
      root.pointerUsed()
      root.removeRequested()
    }
  }
}
