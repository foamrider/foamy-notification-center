"""Exercise local favicon lookup and both icon fallbacks on the real QML card."""

from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import shutil
import subprocess
import sys
import tempfile

from favicon_test import png

KIT = Path(os.environ.get("FOAMY_KIT", Path.home() / "GitHub/Personal/foamy-kit"))
sys.path.insert(0, str(KIT / "preview"))
import hostenv  # noqa: E402  (foamy-kit's preview/hostenv.py)

source = Path(__file__).resolve().parents[1]
# By manifest id, not folder name: a worktree or clone may be named anything.
center = json.loads((source / "manifest.json").read_text())["id"] == "foamy.notification-center"
# The plugin's native helper (foamy-<x>-helper for manifest id foamy.<x>) answers `favicon`.
helper = "foamy-" + json.loads((source / "manifest.json").read_text())["id"].split(".", 1)[1] + "-helper"
base = Path(tempfile.mkdtemp(prefix="foamy-browser-ui-"))
app = base / "app"
app.mkdir()
for name in ["Commons", "Ui"]:
    # hostenv.root(): the installed 4.5 shell unless OMARCHY_TEST_ROOT / FOAMY_HOST_45 pick another.
    (app / name).symlink_to(hostenv.root() / "shell" / name, target_is_directory=True)
(app / "plugin").symlink_to(source, target_is_directory=True)
failed_helper = (
    (source / "components/BrowserIcons.qml")
    .read_text()
    .replace('import "../BrowserIdentity.js"', 'import "plugin/BrowserIdentity.js"')
)
failed_helper = failed_helper.replace('import "../kit/FoamyNative.js"', 'import "plugin/kit/FoamyNative.js"')
failed_helper = failed_helper.replace(
    '    command: root.helper ? FoamyNative.command(FoamyNative.localPath(Qt.resolvedUrl("..")), root.helper, ["favicon"]) : []',
    '    command: ["/nonexistent/foamy-favicon-test-helper"]',
)
assert "/nonexistent/foamy-favicon-test-helper" in failed_helper
(app / "FailedBrowserIcons.qml").write_text(failed_helper)
(app / "fallback.svg").write_text(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="6" fill="#e05555"/><text x="16" y="23" text-anchor="middle" fill="white" font-size="22">V</text></svg>'
)
home = base / "home"
database = home / ".config/vivaldi/Default/Favicons"
database.parent.mkdir(parents=True)
with closing(sqlite3.connect(database)) as db:
    db.executescript(
        "CREATE TABLE icon_mapping (page_url TEXT, icon_id INTEGER); CREATE TABLE favicon_bitmaps (icon_id INTEGER, image_data BLOB, width INTEGER, height INTEGER, last_updated INTEGER);"
    )
    db.execute("INSERT INTO icon_mapping VALUES (?, 1)", ("https://teams.example.com/chat",))
    db.execute("INSERT INTO favicon_bitmaps VALUES (1, ?, 32, 32, 100)", (png(),))
    db.commit()

# Keep the browser's exclusive cache lock throughout the actual QML/helper flow.
browser = sqlite3.connect(database)
browser.execute("PRAGMA locking_mode=EXCLUSIVE")
browser.execute("BEGIN EXCLUSIVE")
browser.commit()

# Stack headers accept only theme names or the archive's own normalized images
# (a tampered archive must not name arbitrary files or image providers), so the
# fixture's app icon lives where the archive keeps its copies.
archive_icon = home / ".local/state/omarchy-notification-center/images/1000-1-appIcon.png"
archive_icon.parent.mkdir(parents=True)
archive_icon.write_bytes(png())
app_icon = ('"' + archive_icon.as_uri() + '"') if center else 'Qt.resolvedUrl("fallback.svg").toString()'
# Real pictures a tampered archive could name: outside the store, and reached
# from the store's image folder by "..".
outside_icon = base / "outside.png"
outside_icon.write_bytes(png())
(archive_icon.parent.parent / "escaped.png").write_bytes(png())

widget = (
    """NotificationStackHeader {
      id: card; x: 20; y: 20; width: 420
      compact: false
      group: Object.assign({}, root.groups[0], {appIcon:root.entry.appIcon,favicon:root.iconSource})
    }"""
    if center
    else """NotificationCard {
      id: card; x: 20; y: 20; width: 420
      app:"Vivaldi"; appIcon:root.entry.appIcon; favicon:root.iconSource
      summary:"Design review";body:"teams.example.com\\nThe updated files are ready to review."
    }"""
)
model_import = (
    'import "plugin/Model.js" as Model\nimport "plugin/BrowserIdentity.js" as BrowserIdentity\n' if center else ""
)
model_properties = (
    """  property string grouping:"hostname"
  readonly property var groups:Model.groupsFor([entry,{key:"900-1",app:"Vivaldi",body:"mail.example.com\\nNew mail",timestamp:900}],grouping,BrowserIdentity)
"""
    if center
    else ""
)
identity_entry = "groups[0].iconEntry" if center else "entry"
model_check = (
    """        compare(root.groups.length,2);compare(root.groups[0].label,"teams.example.com")
        root.grouping="browser";compare(root.groups.length,1);compare(root.groups[0].iconEntry,null);compare(root.iconSource,"");verify(appIcon.visible)
        root.grouping="none";compare(root.groups.length,2)
        root.grouping="hostname";compare(root.groups.length,2)
        tryCompare(favicon,"status",Image.Ready)
"""
    if center
    else ""
)
(app / "shell.qml").write_text(
    """import QtQuick
import QtTest
import Quickshell
import qs.Commons
import qs.Commons as Commons
import "plugin/components"
MODEL_IMPORT
ShellRoot {
  id: root
  MODEL_PROPERTIES
  property var entry:({key:"1000-1",timestamp:1000,app:"Vivaldi",body:"teams.example.com\\nNew message",appIcon:APP_ICON})
  property string overrideSource:"resolved"
  readonly property string iconSource:overrideSource==="resolved" ? resolver.source(IDENTITY_ENTRY) : overrideSource
  BrowserIcons { id:resolver; helper:"HELPER" }
  FailedBrowserIcons { id:failedResolver; helper:"HELPER" }
  FloatingWindow {
    id:window;visible:true;implicitWidth:500;implicitHeight:250;color:Commons.Color.background
    WIDGET
    property bool ready:false
    Timer {interval:400;running:true;onTriggered:window.ready=true}
    TestCase {
      name:"BrowserIcons";when:window.ready
      onCompletedChanged:if(completed)console.log("BROWSER_UI",qtest_results.passCount,"passed",qtest_results.failCount,"failed")
      // QtTest's own messages do not reach the qs log; these lines do.
      function check(ok,what){if(!ok)console.log("BROWSER_UI FAIL "+what);verify(ok,what)}
      function same(actual,expected,what){if(actual!==expected)console.log("BROWSER_UI FAIL "+what+": "+JSON.stringify(actual)+" instead of "+JSON.stringify(expected));compare(actual,expected,what)}
      function capture(name){var done=false;card.grabToImage(function(r){verify(r.saveToFile(Qt.resolvedUrl(name+".png").toString().replace("file://","")));done=true});tryVerify(function(){return done})}
      function test_failed_helper_start_does_not_block_the_queue(){
        var row={app:"Vivaldi",body:"failed.example.com\\nMessage"}
        failedResolver.warm([row])
        verify(failedResolver.active!==null)
        tryVerify(function(){return failedResolver.active===null},5000)
        compare(failedResolver.requests.length,0);compare(Object.keys(failedResolver.pending).length,0)
        compare(failedResolver.source(row),"")
        verify(Object.keys(failedResolver.icons).length===1)
      }
      function test_local_cache_and_fallback(){
        var favicon=findChild(card,"notificationFavicon"),appIcon=findChild(card,"notificationAppIcon")
        resolver.warm([root.entry,{app:"Vivaldi",body:"missing.example.com\\nMessage"}])
        tryVerify(function(){return root.iconSource.indexOf("file://")===0})
        tryCompare(favicon,"status",Image.Ready);tryCompare(appIcon,"status",Image.Ready)
        verify(favicon.visible);verify(!appIcon.visible);capture("favicon-wide-dark")
        card.width=280;waitForRendering(card);capture("favicon-narrow-dark")
        Commons.Color.background="#eff1f5";Commons.Color.foreground="#4c4f69";Commons.Color.accent="#1e66f5";card.width=420;waitForRendering(card);capture("favicon-wide-light")
MODEL_CHECK
        root.overrideSource=Qt.resolvedUrl("missing.png").toString()
        tryCompare(favicon,"status",Image.Error);verify(!favicon.visible);verify(appIcon.visible);capture("fallback-missing")
        root.overrideSource="";verify(appIcon.visible);capture("fallback-disabled")
        tryVerify(function(){return resolver.requests.length===0 && resolver.active===null})
        compare(resolver.source({app:"Vivaldi",body:"missing.example.com\\nMessage"}),"")
      }
      function test_untrusted_app_icons_are_not_loaded(){
        var appIcon=findChild(card,"notificationAppIcon"),trusted=root.entry.appIcon
        var visibleGlyph=function(){for(var i=0;i<appIcon.parent.children.length;i++){var c=appIcon.parent.children[i];if(c.text!==undefined&&c.visible)return c.text}return ""}
        var use=function(icon){root.entry=Object.assign({},root.entry,{appIcon:icon})}
        root.overrideSource=""
        // Rejected icon paths leave the default bell visible.
        for(var value of [OUTSIDE_URI,OUTSIDE_PATH,card.storeImages+"../escaped.png",card.storeImages+"x/../../escaped.png","https://example.test/a.png","image://icon/foot","/etc/hostname"]){
          use(value)
          same(card.iconSource,"","header icon for "+value);same(String(appIcon.source),"","loaded image for "+value)
          check(!appIcon.visible,"no image shows for "+value);same(visibleGlyph(),String.fromCodePoint(0xf009a),"default bell for "+value)
        }
        root.entry=Object.assign({},root.entry,{glyph:"★"})
        same(visibleGlyph(),"★","the archived app glyph replaces the default bell")
        use(trusted);tryCompare(appIcon,"status",Image.Ready);same(String(appIcon.source),trusted,"the archive's own copy loads")
        check(appIcon.visible,"the archive's own copy shows");same(visibleGlyph(),"","no glyph beside the archive's own copy")
      }
    }
  }
}
""".replace("WIDGET", widget)
    .replace("MODEL_IMPORT", model_import)
    .replace("MODEL_PROPERTIES", model_properties)
    .replace("IDENTITY_ENTRY", identity_entry)
    .replace("MODEL_CHECK", model_check)
    .replace("APP_ICON", app_icon)
    .replace("OUTSIDE_URI", json.dumps(outside_icon.as_uri()))
    .replace("OUTSIDE_PATH", json.dumps(str(outside_icon)))
    .replace("HELPER", helper)
)
runtime = base / "runtime"
runtime.mkdir(mode=0o700)
# A temporary HOME must not invoke Python through a user's runtime-manager shim.
cli = base / "bin"
cli.mkdir()
(cli / "python3").symlink_to(sys.executable)
env = dict(
    os.environ,
    HOME=str(home),
    PATH=str(cli) + ":" + os.environ["PATH"],
    XDG_CONFIG_HOME=str(home / ".config"),
    XDG_CACHE_HOME=str(home / ".cache"),
    XDG_STATE_HOME=str(home / ".local/state"),
    XDG_RUNTIME_DIR=str(runtime),
    QT_QPA_PLATFORM="offscreen",
    QT_QUICK_BACKEND="software",
    QT_QPA_PLATFORMTHEME="basic",
    QT_STYLE_OVERRIDE="Fusion",
)
for key in ["DISPLAY", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"]:
    env.pop(key, None)
hostenv.isolate(env, base)
env.update(hostenv.make(base, app, env=env))
env["PATH"] = str(cli) + ":" + env["PATH"]
# qs and dbus-run-session's daemon in one process group, stopped as a whole
# when the block ends (with the scripts qs's Processes started).
log = base / "qs.log"
try:
    with (
        log.open("w") as out,
        hostenv.ProcessGroup(
            ["dbus-run-session", "--", "quickshell", "-p", str(app), "--no-color"],
            env=env,
            stdout=out,
            stderr=subprocess.STDOUT,
        ) as shell,
    ):
        status = shell.wait(60)
finally:
    browser.close()
output = log.read_text()
print(output)
hostenv.check(env, output, *hostenv.calls(base))
assert status == 0 and "BROWSER_UI 4 passed 0 failed" in output, f"browser-ui failed; log and captures in {base}"
# Keep the captures only when they are needed to see what failed.
shutil.rmtree(base)
