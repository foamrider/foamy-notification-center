// foamy-kit 0.18.1 f2640a519e199f6997700b2905bff3f2b62ff1e18ea9c5406381ba044a1a6036 — do not edit; change foamy-kit and run sync
import QtQuick

// Keep the loading glyph visible when reduced motion stops the animation.
FoamyIcon {
  id: root
  property string idleName: "refresh-cw"
  property bool spinning: false
  name: spinning ? "refresh-cw" : idleName

  RotationAnimation on rotation {
    running: root.spinning && root.visible && !FoamyMotion.reduceMotion
    from: 0
    to: 360
    duration: FoamyMotion.spin
    loops: Animation.Infinite
    onStopped: root.rotation = 0
  }
}
