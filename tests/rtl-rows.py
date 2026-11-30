"""Verify text and dismiss hit regions do not overlap in either direction."""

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
base = Path(tempfile.mkdtemp(prefix="foamy-center-rtl-"))
app = base / "app"
app.mkdir()
for name in ["Commons", "Ui"]:
    # hostenv.root(): the installed 4.5 shell unless OMARCHY_TEST_ROOT / FOAMY_HOST_45 pick another.
    (app / name).symlink_to(hostenv.root() / "shell" / name)
(app / "plugin").symlink_to(source)
runtime = base / "runtime"
runtime.mkdir(mode=0o700)
(app / "shell.qml").write_text("""import QtQuick
import QtTest
import Quickshell
import Quickshell.Io
import "plugin/kit" as Kit
import "plugin/components" as Components
ShellRoot {
 // The shell's language file: Arabic turns FoamyI18n.rightToLeft on.
 FileView { id: language; path: Quickshell.env("OMARCHY_LANGUAGE_FILE") }
 FloatingWindow {
  id: window; visible: true; implicitWidth: 500; implicitHeight: 500
  Components.NotificationRow {
   id: row; width: 420; height: implicitHeight; expanded: true; hasCursor: true; first: true; last: true; groupCritical: true
   entry: ({summary:"A long message that must stay outside the dismiss button",body:"A longer body with enough text to wrap at narrow widths without entering the dismiss hit area.",timestamp:1}); now: 100000
   LayoutMirroring.enabled: Kit.FoamyI18n.rightToLeft
   LayoutMirroring.childrenInherit: true
   property int removed: 0
   onRemoveRequested: removed++
  }
  Components.NotificationStackHeader {
   id: stackHeader; y: 260; width: 420
   group: ({app:"Chat",label:"Chat",glyph:"\\u{f009a}",entries:[{key:"1-1"}],timestamp:1,critical:false})
   now: 100000
  }
  Timer { interval: 300; running:true; onTriggered: test.ready=true }
  TestCase {
   id: test; property bool ready: false; when: ready; name:"NotificationRowDirection"
   function test_direction() {
    var texts=findChild(row,"notificationRowText"), dismiss=findChild(row,"notificationRowDismiss");
    verify(texts!==null && dismiss!==null);
    for(var rtl of [false,true]) {
     language.setText(rtl ? "ar\n" : "en\n");
     tryCompare(Kit.FoamyI18n, "rightToLeft", rtl, 10000);
     for(var width of [420,280]) {
      row.width=width;
      var apart=function(){var textX=texts.mapToItem(row,0,0).x, dismissX=dismiss.mapToItem(row,0,0).x; return texts.width>100 && (rtl ? textX>=dismissX+dismiss.width : textX+texts.width<=dismissX)};
      tryVerify(apart, 5000, (rtl?"RTL ":"LTR ")+width+": the text and the dismiss button overlap");
      var before=row.removed; mouseClick(dismiss); compare(row.removed,before+1);
      var done=false;row.grabToImage(function(result){verify(result.saveToFile(Qt.resolvedUrl((rtl?"rtl-":"ltr-")+width+".png").toString().replace("file://","")));done=true});tryVerify(function(){return done});
     }
    }
   }
   // Sender markup is shown as plain text: entities decoded (relays escape up to
   // three times), allowed tags dropped, a link keeps only its label, and any other
   // tag stays literal, so nothing can load a file or open a link.
   function test_markup_is_plain_text() {
    var saved=row.entry;
    row.entry={summary:'<b>Bold</b> &amp;amp; <a href="https://x.test">link</a> <3',body:'<img src="file:///etc/passwd">',timestamp:1};
    var lines=[], column=findChild(row,"notificationRowText");
    // QtTest messages do not reach the log: say what failed before failing.
    var check=function(ok,what){if(!ok)console.log("RTL_ROWS FAIL",what); verify(ok,what)};
    for(var i=0;i<column.children.length;i++){var item=column.children[i]; if(item.textFormat!==undefined){lines.push(item.text); check(item.textFormat===Text.PlainText,"row text "+JSON.stringify(item.text)+" is not plain text")}}
    check(lines.indexOf("Bold & link <3")>=0, "summary shown as "+JSON.stringify(lines));
    check(lines.indexOf('<img src="file:///etc/passwd">')>=0, "body shown as "+JSON.stringify(lines));
    row.entry=saved;
   }
   function test_stack_header_bounds_multiline_app_and_clips_avatar() {
    var check=function(ok,what){if(!ok)console.log("RTL_ROWS FAIL",what); verify(ok,what)};
    var singleHeight=stackHeader.implicitHeight;
    var icon=findChild(stackHeader,"notificationAppIcon");
    check(icon!==null && icon.parent.clip===true, "avatar must clip oversized glyphs");
    stackHeader.group={app:"Line 1\\nLine 2\\nLine 3",label:"Line 1\\nLine 2\\nLine 3",glyph:"WIDE GLYPH TEXT",entries:[{key:"1-1"}],timestamp:1,critical:false};
    check(stackHeader.implicitHeight===singleHeight, "multiline header label grew height from "+singleHeight+" to "+stackHeader.implicitHeight);
   }
   onCompletedChanged: if(completed)console.log("RTL_ROWS",qtest_results.passCount,"passed",qtest_results.failCount,"failed")
  }
 }
}
""")
# A private home and config: on 4.5 the shell language is $XDG_CONFIG_HOME/omarchy/language.
home = base / "home"
home.mkdir()
language = base / "language"
language.write_text("en\n")
env = dict(
    os.environ,
    HOME=str(home),
    XDG_CONFIG_HOME=str(home / ".config"),
    XDG_STATE_HOME=str(home / ".local/state"),
    XDG_RUNTIME_DIR=str(runtime),
    OMARCHY_LANGUAGE_FILE=str(language),
    QT_QPA_PLATFORM="offscreen",
    QT_QPA_PLATFORMTHEME="generic",
    QT_QUICK_BACKEND="software",
)
env.pop("WAYLAND_DISPLAY", None)
hostenv.isolate(env, base)
env.update(hostenv.make(base, app, env=env))
# Its own process group, stopped as a whole when the block ends.
log = base / "qs.log"
with (
    log.open("w") as out,
    hostenv.ProcessGroup(
        ["quickshell", "-p", str(app), "--no-color"], env=env, stdout=out, stderr=subprocess.STDOUT
    ) as shell,
):
    status = shell.wait(60)
output = log.read_text()
print(output)
hostenv.check(env, output, *hostenv.calls(base))
assert status == 0 and "RTL_ROWS 4 passed 0 failed" in output, f"rtl-rows failed; log and captures in {base}"
# Keep the captures only when they are needed to see what failed.
shutil.rmtree(base)
