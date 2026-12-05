// foamy-kit 0.19.1 fd4ba4966c06d34dee81c9170929314d54977c151c6d55e88bafa29822989027 — do not edit; change foamy-kit and run sync
import QtQuick
import Quickshell.Io

// wl-copy serves the selection until the compositor replaces it. Keep one
// owner in FoamyShared across number fields, including after the selecting popup closes.
Process {
  id: owner
  property string pending: ""
  property string served: ""
  property bool replacing: false
  command: ["/usr/bin/wl-copy", "--foreground", "--primary", "--type", "text/plain;charset=utf-8"]

  readonly property Timer keyboardDelay: Timer {
    interval: 100
    onTriggered: owner.publish()
  }

  function offer(selection: string, keyboard: bool) {
    if (selection.length > 32767)
      return
    keyboardDelay.stop()
    // A repeated selection already belongs to this live compositor owner.
    // Its exit clears served, so the next explicit selection can reclaim it.
    pending = !replacing && selection === served ? "" : selection
    if (!pending)
      return
    // Debounce replacements only while we own PRIMARY. Losing that owner
    // cancels the queued offer before it can displace another selection.
    if (keyboard && running && served)
      keyboardDelay.restart()
    else
      publish()
  }

  function publish() {
    if (!pending || keyboardDelay.running || replacing)
      return
    if (running) {
      if (served) {
        replacing = true
        signal(9)
      }
    } else {
      stdinEnabled = true
      running = true
    }
  }

  onStarted: {
    if (!pending) {
      // The selection collapsed while the writer was starting.
      replacing = true
      signal(9)
      return
    }
    served = pending
    write(served)
    stdinEnabled = false
    pending = ""
  }
  onRunningChanged: if (!running) {
    if (!served && !replacing)
      console.warn("foamy-kit: could not start the primary selection writer")
    served = ""
    if (replacing) {
      replacing = false
      Qt.callLater(publish)
    } else {
      // An external owner took PRIMARY. A queued older keystroke must not reclaim it.
      keyboardDelay.stop()
      pending = ""
    }
  }
  onExited: function (code, status) {
    if (code !== 0 && status === 0)
      console.warn("foamy-kit: primary selection writer exited with code " + code)
  }
}
