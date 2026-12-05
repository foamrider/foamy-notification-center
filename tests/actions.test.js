const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const vm = require("node:vm")
const test = require("node:test")
const Model = require("./qml-process.cjs").loadJs("Model.js")
const helper = require("./helper.cjs")
// The revision of a row as the panel shows it (`list` and `watch` give one).
const SHOWN = "0123456789abcdef".repeat(4)

const panel = fs.readFileSync(path.join(__dirname, "../Panel.qml"), "utf8")
const start = panel.indexOf("  function activate(")
const activate = panel.slice(start, panel.indexOf("\n  }", start) + 4)

function view(mode = "Auto") {
  const state = vm.createContext({
    clickAction: mode, approvalHint: {stop() {}}, Model, store: { focusNotification(row, useDefault) { state.delegated.push([row, useDefault]) } }, omarchyPath: "/omarchy",
    actions: [], images: [], delegated: [], removed: [], closed: 0,
    Util: { execArgv(argv) { state.actions.push(argv) } },
    Quickshell: { execDetached(argv) { state.images.push(argv) } },
    remove(key) { state.removed.push(key) }, close() { state.closed++ }
  })
  state.root = state
  vm.runInContext(activate, state)
  return state
}

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "notification-actions-"))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const source = path.join(temp, "source")
  const store = path.join(temp, "store")
  fs.mkdirSync(path.join(source, "history"), { recursive: true })
  const env = { ...process.env, NC_SRC_DIR: source, NC_SRC_HISTORY: path.join(source, "history"),
    NC_STORE: store, NC_PREVIEWS: "0" }
  return { temp, source, env, archive: path.join(store, "archive.jsonl"), run(command) {
    const result = helper.spawnSync([command], { env, encoding: "utf8" })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  } }
}

// No sender command and no button label of a sender may reach the center.
function assertDisarmed(entries) {
  for (const row of entries) {
    for (const name of ["exec", "execArgv", "actions", "execActions"])
      assert.equal(Object.hasOwn(row, name), false, `${row.key} keeps ${name}`)
  }
}

test("sync discards sender commands and button labels from live and historical notifications, and keeps the picture path", t => {
  const f = fixture(t)
  const timestamp = Date.now()
  const files = ["/tmp/a picture.png", "/tmp/another picture.JPEG"]
  for (let i = 0; i < 2; i++) {
    const argv = ["bash", "-c", "arbitrary sender command", `file://${files[i]}`]
    fs.writeFileSync(path.join(i ? f.source : path.join(f.source, "history"), `${timestamp + i}-${i}.json`),
      JSON.stringify({ timestamp: timestamp + i, app: "Actions", summary: "Picture",
        exec: "arbitrary legacy command", execArgv: i ? JSON.stringify(argv) : argv,
        actions: ["View", "Reply"], execActions: [["bash", "-c", "x"]] }))
  }
  f.run("sync")
  const entries = f.run("list")
  assert.equal(entries.length, 2)
  assertDisarmed(entries)
  assertDisarmed(fs.readFileSync(f.archive, "utf8").trim().split("\n").map(JSON.parse))
  // The picture survives from both an argv array and a JSON-string argv.
  assert.deepEqual(entries.map(row => row.file).sort(), [...files].sort())
})

test("sync and backfill strip both command fields from old archives and retain only image paths", t => {
  const f = fixture(t)
  const timestamp = Date.now()
  const commands = [
    { execArgv: ["bash", "-c", "command"] },
    { execArgv: JSON.stringify(["viewer", "file:///tmp/image with spaces.webp"]) },
    { exec: "viewer /tmp/legacy.gif" },
    { file: "https://example.test/picture.png", execArgv: "bad JSON" },
    { file: "/tmp/run.desktop", execArgv: [] },
    { file: "/tmp/valid.png", exec: "command", execArgv: ["command"] },
  ]
  f.run("list")
  for (const command of ["sync", "backfill"]) {
    // Pretty field spacing exercises migration detection in imported archives.
    const rows = commands.map((fields, i) => ({ key: `${timestamp}-${i}`, timestamp, ...fields }))
    fs.writeFileSync(f.archive, rows.map(row => JSON.stringify(row).replace(/":/g, '" : ')).join("\n") + "\n")
    f.run(command)
    const entries = fs.readFileSync(f.archive, "utf8").trim().split("\n").map(JSON.parse)
    assertDisarmed(entries)
    const byKey = new Map(entries.map(row => [row.key, row]))
    assert.deepEqual(rows.map(row => byKey.get(row.key).file), ["", "/tmp/image with spaces.webp", "/tmp/legacy.gif", "", "", "/tmp/valid.png"])
    const before = fs.readFileSync(f.archive, "utf8")
    f.run(command)
    assert.equal(fs.readFileSync(f.archive, "utf8"), before)
  }
})

test("execArgv-only archives are automatically disarmed", t => {
  const f = fixture(t)
  f.run("list")
  const timestamp = Date.now()
  fs.writeFileSync(f.archive, JSON.stringify({ key: `${timestamp}-1`, timestamp,
    execArgv: '["bash", "-c", "command"]' }) + "\n")
  f.run("sync")
  const entries = f.run("list")
  assert.equal(entries.length, 1)
  assertDisarmed(entries)
})

test("old commands are ignored before migration, including shell, URL and malformed vectors", () => {
  for (const execArgv of ['["bash", "-c", "command"]', '["xdg-open", "https://example.test/"]',
    ["command"], "bad JSON", "null", "{}", "[]", '["xdg-open", 3]', undefined]) {
    const state = view()
    state.activate({ key: "100-1", app: "Browser", execArgv, exec: "command" })
    assert.equal(state.actions.length + state.images.length, 0)
    assert.equal(state.delegated.length, 1)
    assert.equal(state.delegated[0][0].app, "Browser")
    assert.equal(state.removed.length, 0)
    assert.equal(state.closed, 0)
  }
})

test("a picture click is offered only for a row with an accepted copy, and passes only the intent, key and shown revision; click settings still override it", () => {
  const copy = "/state/omarchy-notification-center/images/100-1-preview.png"
  // `file` is the sender's path; without an accepted copy in `preview` nothing opens.
  for (const fields of [{}, { file: "/tmp/sender.png" }, { file: "/tmp/sender.png", preview: "" },
    { preview: "file:///tmp/sender.png" }, { preview: "/state/omarchy-notification-center/images/100-1-preview.png" },
    { preview: "file:///state/omarchy-notification-center/images/100-2-preview.png" },
    { preview: "file:///state/omarchy-notification-center/images/100-1-image.png" },
    { preview: "https://example.test/images/100-1-preview.png" }, { preview: ["file://" + copy] }]) {
    assert.equal(Model.fileCommand({ key: "100-1", app: "Browser", revision: SHOWN, ...fields }), null, JSON.stringify(fields))
  }
  // Without the revision of the row shown, nothing opens either.
  for (const revision of [undefined, "", SHOWN.toUpperCase(), SHOWN + "0", 7])
    assert.equal(Model.fileCommand({ key: "100-1", preview: "file://" + copy, revision }), null, String(revision))
  assert.equal(Model.fileCommand({ key: 1001, preview: "file:///s/images/1001-preview.png" }), null)
  for (const [fileAction, intent] of [["", "view-image"], ["edit-screenshot", "edit-screenshot"], ["arbitrary", "view-image"]]) {
    const row = { key: "100-1", app: "Browser", file: "/tmp/sender.png", fileAction, preview: "file://" + copy, revision: SHOWN }
    assert.deepEqual(Model.fileCommand(row), [intent, "100-1", SHOWN])
  }
  // "Auto" lets the service try the sender's default action first; "Focus the
  // app" asks for the app window only; "Nothing" does nothing.
  const row = { key: "100-1", app: "Browser", file: "/tmp/preview.png", preview: "file://" + copy, execArgv: '["bash", "-c", "command"]' }
  for (const [mode, expected] of [["Auto", [[row, true]]], ["Focus the app", [[row, false]]], ["Nothing", []]]) {
    const state = view(mode)
    state.activate(row)
    assert.deepEqual(state.delegated, expected, mode)
    assert.equal(state.actions.length + state.images.length + state.removed.length, 0, mode)
    assert.equal(state.closed, 0, mode)
  }
})

const serviceSource = fs.readFileSync(path.join(__dirname, "../Service.qml"), "utf8")
const { focusService } = require("./qml-process.cjs")
test("a confirmed unavailable default focuses the app, and an invoked default completes directly", () => {
  const row = { key: "100-1", app: "Vivaldi", revision: SHOWN }
  const state = focusService()
  state.focusNotification(row)
  assert.deepEqual(Array.from(state.focusProc.command), ["timeout", "--kill-after=1s", "5s", "omarchy-shell", "foamy.notifications", "invokeDefaultWithApproval", row.key])
  state.focusProc.running = false
  state.finishFocus(0, 0, "unavailable")
  assert.deepEqual(Array.from(state.focusProc.command), ["timeout", "--kill-after=1s", "5s", "bash", "/plugin/bin/focus-notification-app", "/omarchy", row.app])
  state.focusProc.running = false
  state.finishFocus(0, 0, "")
  assert.equal(state.completed, 1)
  const live = focusService()
  live.focusNotification(row)
  live.focusProc.running = false
  live.finishFocus(0, 0, "invoked")
  assert.equal(live.completed, 1)
  assert.equal(live.removed.length, 0)
})

test("an inconclusive default never starts the picture or app fallback", () => {
  for (const preview of ["", "file:///s/images/100-1-preview.png"]) {
    for (const [code, status, reply] of [[124, 0, ""], [1, 0, "unavailable"], [0, 1, "invoked"], [0, 0, ""],
        [0, 0, "Target not found."], [0, 0, "Function not found."], [0, 0, "unexpected"]]) {
      const state = focusService()
      state.focusNotification({ key: "100-1", app: "Vivaldi", preview, revision: SHOWN })
      state.focusProc.running = false
      state.finishFocus(code, status, reply)
      assert.equal(state.focusProc.running, false, "an inconclusive action started a second command")
      assert.equal(state.completed, 0)
      assert.equal(state.openedProc.running, false)
      assert.equal(state.focusError, "Could not confirm whether the notification action ran.")
    }
  }
})
// Foamy runs a sender's command only after its own approval prompt
// (storeInfo.commandApproval); only such a Foamy is asked to run a click.
test("without Foamy's approval gate a click never asks Foamy to run a command",()=>{
 const state=focusService();state.foamyApproves=false
 state.focusNotification({key:"100-1",app:"Vivaldi"})
 assert.deepEqual(Array.from(state.focusProc.command),["timeout","--kill-after=1s","5s","bash","/plugin/bin/focus-notification-app","/omarchy","Vivaldi"])
 assert.equal(state.rowAction.phase,"focusing")
 const picture=focusService();picture.foamyApproves=false
 picture.focusNotification({key:"100-1",app:"omarchy-action",file:"/tmp/a.png",preview:"file:///s/images/100-1-preview.png",fileAction:"edit-screenshot",execArgv:'["unsafe"]',revision:SHOWN})
 assert.deepEqual(Array.from(picture.focusProc.command),["timeout","--kill-after=1s","20s","bash","/plugin/bin/open-notification-image","edit-screenshot","100-1",SHOWN])
})
test("a stock archive row still focuses its app after switching to Foamy", () => {
  const state = focusService()
  state.focusNotification({ key: "stock-abc", app: "Vivaldi", revision: SHOWN })
  assert.deepEqual(Array.from(state.focusProc.command).slice(3), ["bash", "/plugin/bin/focus-notification-app", "/omarchy", "Vivaldi"])
})
test("a click Foamy is checking keeps the panel open and opens nothing else",()=>{
 const visit = {}
 const state=focusService();state.focusNotification({key:"100-1",app:"Vivaldi",preview:"file:///s/images/100-1-preview.png"},true,"",visit)
 const asked=Array.from(state.focusProc.command)
 state.focusProc.running=false;state.finishFocus(0,0,"checking")
 assert.deepEqual(Array.from(state.focusProc.command),asked,"no fallback ran")
 assert.equal(state.completed,0);assert.equal(state.focusError,"");assert.equal(state.removed.length,0)
 assert.equal(state.hintVisit,visit,"approval guidance belongs to the invoking panel visit")
})
// A reply from a Foamy that was replaced while the click ran (distrustPeer
// counted a new peerGeneration) closes nothing, says nothing, falls back to nothing.
test("a click's reply from a replaced Foamy counts for nothing",()=>{
 for(const output of ["invoked","checking","approval","busy","unavailable",""]) {
  const state=focusService();state.focusNotification({key:"100-1",app:"Vivaldi",preview:"file:///s/images/100-1-preview.png"})
  const asked=Array.from(state.focusProc.command)
  state.peerGeneration++
  state.focusProc.running=false;state.finishFocus(output?0:1,0,output)
  assert.deepEqual(Array.from(state.focusProc.command),asked,output+": no fallback ran")
  assert.equal(state.focusProc.running,false,output)
  assert.equal(state.completed,0,output);assert.equal(state.focusError,"",output);assert.equal(state.rowAction,null,output)
  // The next click asks under the new generation and counts again.
  state.focusNotification({key:"100-1",app:"Vivaldi"})
  state.focusProc.running=false;state.finishFocus(0,0,"invoked")
  assert.equal(state.completed,1,output)
 }
})
test("a click Foamy holds for approval shows why, keeps the entry and opens nothing else",()=>{
 const visit = {}
 const state=focusService();state.focusNotification({key:"100-1",app:"Vivaldi",preview:"file:///s/images/100-1-preview.png"},true,"",visit)
 const asked=Array.from(state.focusProc.command)
 state.focusProc.running=false;state.finishFocus(0,0,"approval")
 assert.equal(state.focusError,"")
 assert.deepEqual(Array.from(state.focusProc.command),asked,"no fallback ran")
 assert.equal(state.rowAction,null);assert.equal(state.removed.length,0);assert.equal(state.completed,0)
 assert.equal(state.hintVisit,visit,"approval guidance belongs to the invoking panel visit")
})
test("focus failure and busy action retain history; focus-only skips the callback",()=>{
 const state=focusService();state.focusNotification({key:"100-1",app:"Vivaldi"},false)
 assert.equal(state.rowAction.phase,"focusing")
 state.focusProc.running=false;state.finishFocus(1,0,"")
 assert.equal(state.removed.length,0);assert.ok(state.focusError)
 state.focusNotification({key:"100-1",app:"Vivaldi"})
 state.focusProc.running=false;state.finishFocus(0,0,"busy")
 assert.equal(state.removed.length,0);assert.equal(state.rowAction,null);assert.ok(state.focusError)
})
test("invalid app identity cannot become a stock focus regex",()=>{
 const state=focusService();state.focusNotification({key:"100-1",app:".*"},false)
 assert.equal(state.focusProc.running,false);assert.ok(state.focusError)
 state.focusNotification({key:"100-1",app:"org.example.App"},false)
 assert.equal(state.focusProc.command[6],"org\\.example\\.App")
})

test("a failed launch retains the row and a subsequent focus can run",()=>{
 const {processFixture}=require("./qml-process.cjs")
 const state=focusService()
 state.focusProc=processFixture(serviceSource,"focusProc",state,{focusOutput:{text:""}})
 state.focusNotification({key:"100-1",app:"Vivaldi"})
 assert.deepEqual(Array.from(state.focusProc.command),["timeout","--kill-after=1s","5s","omarchy-shell","foamy.notifications","invokeDefaultWithApproval","100-1"])
 // With no exited() the failed launch still settles and never starts a fallback.
 state.focusProc.failStart()
 assert.equal(state.focusProc.launched,false)
 assert.equal(state.focusError,"Could not confirm whether the notification action ran.")
 state.focusNotification({key:"100-1",app:"Vivaldi"},false)
 state.focusProc.failStart()
 assert.match(state.focusError,/Could not focus the sending app/);assert.equal(state.rowAction,null)
 assert.equal(state.removed.length,0);assert.equal(state.completed,0)
 // A normal end (exited, then running -> false) finishes once.
 state.focusNotification({key:"100-1",app:"Vivaldi"},false)
 state.focusProc.exit(0,0)
 assert.deepEqual(Array.from(state.removed),[]);assert.equal(state.completed,1);assert.equal(state.focusProc.launched,false)
})
 test("no window silently retains history and clears stale focus feedback",()=>{
 const state=focusService()
 state.focusNotification({key:"100-1",app:"?"},false)
 assert.ok(state.focusError)
 state.focusNotification({key:"100-1",app:"Background"},false)
 state.focusProc.running=false;state.finishFocus(3,0,"")
 assert.equal(state.focusError,"");assert.equal(state.rowAction,null)
 assert.equal(state.removed.length,0);assert.equal(state.completed,0)
 })
 test("focus helper distinguishes absent windows from failed queries and focus, and a hung hyprctl is bounded by timeout",t=>{
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"notification-focus-"))
 t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
 fs.mkdirSync(path.join(temp,"bin"))
 fs.writeFileSync(path.join(temp,"hyprctl"),'#!/bin/bash\n[[ ${HANG:-0} == 0 ]] || { trap "" TERM; exec sleep 30 </dev/null >/dev/null 2>&1; }\n[[ ${QUERY_FAIL:-0} == 0 ]] || exit 1\nprintf "%s" "$CLIENTS"\n',{mode:0o755})
 fs.writeFileSync(path.join(temp,"bin/omarchy-hyprland-focus-app"),'#!/bin/bash\nexit "${FOCUS_CODE:-0}"\n',{mode:0o755})
 const helper=path.join(__dirname,"../bin/focus-notification-app")
 const run=(clients,extra={})=>spawnSync("bash",[helper,temp,"Background"],{env:{...process.env,PATH:temp+":"+process.env.PATH,CLIENTS:clients,...extra},encoding:"utf8"}).status
 assert.equal(run("[]"),3)
 assert.equal(run("bad JSON"),5)
 assert.equal(run("[]",{QUERY_FAIL:"1"}),1)
 // A reply that is not a client list is a failed query, never "no window" (3).
 for(const reply of ["{}","null",'"x"']) {
  const code=run(reply)
  assert.notEqual(code,0,reply);assert.notEqual(code,3,reply)
 }
 const clients=JSON.stringify([{class:"Background",address:"0x1"}])
 assert.equal(run(clients),0)
 // An Omarchy agent window is found by its title.
 assert.equal(run(JSON.stringify([{class:"x",initialClass:"org.omarchy.agent",initialTitle:"Background",address:"0x2"}])),0)
 assert.equal(run(JSON.stringify([{class:"x",initialClass:"other",initialTitle:"Background",address:"0x2"}])),3)
 assert.equal(run(clients,{FOCUS_CODE:"1"}),1)
 // A hung hyprctl that ignores SIGTERM is killed by timeout --kill-after and settles focusProc for retry.
 const state=focusService()
 state.pluginDir=path.resolve(__dirname,"..");state.omarchyPath=temp
 state.focusNotification({key:"100-1",app:"Background"},false)
 const cmd=Array.from(state.focusProc.command)
 cmd[2]="0.2s";cmd[1]="--kill-after=0.2s"
 const hung=spawnSync(cmd[0],cmd.slice(1),{env:{...process.env,PATH:temp+":"+process.env.PATH,HANG:"1"},encoding:"utf8",timeout:3000})
 assert.notEqual(hung.status,0)
 state.focusProc.running=false;state.finishFocus(hung.status||137,hung.signal?1:0,hung.stdout)
 assert.match(state.focusError,/Could not focus the sending app/);assert.equal(state.rowAction,null)
 })


test("live sender actions win for other pictures and their expired rows use the viewer", () => {
 const copy="/state with spaces/images/100-1-preview.png"
 for (const [fileAction, intent] of [["", "view-image"], ["arbitrary command", "view-image"]]) {
  const row = {key:"100-1",app:"omarchy-action",file:"/tmp/image with spaces.png",preview:"file://"+copy,fileAction,execArgv:'["unsafe"]',revision:SHOWN}
  const live = focusService(); live.focusNotification(row)
  live.focusProc.running=false; live.finishFocus(0,0,"invoked")
  assert.equal(live.completed,1); assert.equal(live.removed.length,0)
  const expired = focusService(); expired.focusNotification(row)
  expired.focusProc.running=false; expired.finishFocus(0,0,"unavailable")
  assert.deepEqual(Array.from(expired.focusProc.command),["timeout","--kill-after=1s","20s","bash","/plugin/bin/open-notification-image",intent,"100-1",SHOWN])
  assert.equal(expired.removed.length,0)
  // The opener names the row version it opened; the removal goes through
  // `opened`, which removes only that version. Other output removes nothing.
  const revision="0123456789abcdef".repeat(4)
  expired.focusProc.running=false; expired.finishFocus(0,0,`original ${revision}\n`)
  assert.equal(expired.removed.length,0); assert.equal(expired.completed,1)
  assert.deepEqual(Array.from(expired.openedProc.command),["helper","opened","100-1",revision])
  expired.openedProc.running=false; expired.finishOpened(0,0,'{"ok":true,"removed":true}\n')
  assert.deepEqual(Array.from(expired.removed),[row.key])
  for(const output of ["",'{"ok":true,"removed":false}','{"ok":false,"error":"x"}']) {
   const changed=focusService(); changed.focusNotification(row)
   changed.focusProc.running=false; changed.finishFocus(0,0,"unavailable")
   changed.focusProc.running=false; changed.finishFocus(0,0,`original ${revision}`)
   changed.openedProc.running=false; changed.finishOpened(output?0:1,0,output)
   assert.equal(changed.removed.length,0,output); assert.equal(changed.completed,1)
  }
  for(const output of ["","original","original "+revision.toUpperCase(),"copy","original "+revision+"0"]) {
   const other=focusService(); other.focusNotification(row)
   other.focusProc.running=false; other.finishFocus(0,0,"unavailable")
   other.focusProc.running=false; other.finishFocus(0,0,output)
   assert.equal(other.removed.length,0,output); assert.equal(other.openedProc.running,false,output); assert.equal(other.completed,1)
  }
 }
})
test("screenshot cards and both buttons open the clicked revision without a peer command", () => {
 const row={key:"100-1",app:"Screenshot",fileAction:"screenshot-buttons",preview:"file:///s/images/100-1-preview.png",revision:SHOWN}
 for(const [index,intent] of [[null,"view-image"],[0,"view-image"],[1,"edit-screenshot"]]) {
  const state=focusService()
  const visit={}
  if(index===null) state.focusNotification(row,true,"",visit); else state.pressAction(row,index,visit)
  assert.deepEqual(Array.from(state.focusProc.command.slice(4)),["/plugin/bin/open-notification-image",intent,row.key,SHOWN])
  if(index===1) {
   state.focusProc.running=false; state.finishFocus(0,0,"edit-preview")
   assert.match(state.focusError,/Showing the saved preview/)
   assert.equal(state.lastActionFeedback?.visit,visit,"the panel that started Edit can display the message")
   assert.equal(state.lastActionFeedback.key,row.key)
   assert.equal(state.lastActionFeedback.revision,SHOWN)
   assert.equal(state.completed,0); assert.equal(state.openedProc.running,false)
   state.pressAction({...row,preview:""},1)
   state.focusProc.running=false; state.finishFocus(4,0,"revision "+SHOWN)
   assert.match(state.focusError,/No saved preview/)
   assert.equal(state.completed,0); assert.equal(state.openedProc.running,false)
  }
 }
})
test("an ordinary archived image focuses its app if the image cannot open", () => {
 const row={key:"100-1",app:"Photo",fileAction:"view-image",preview:"file:///s/images/100-1-preview.png",revision:SHOWN}
 for(const code of [2,4]) {
  const state=focusService(); state.focusNotification(row)
  assert.equal(state.focusProc.command[4],"/plugin/bin/open-notification-image")
  state.focusProc.running=false; state.finishFocus(code,0,"revision "+SHOWN)
  assert.equal(state.focusProc.command[4],"/plugin/bin/focus-notification-app")
  assert.equal(state.focusError,"")
 }
})
test("a full screenshot cache keeps the row and tells the user to try again", () => {
 const state=focusService()
 state.pressAction({key:"100-1",app:"Screenshot",fileAction:"screenshot-buttons",preview:"",revision:SHOWN},1)
 state.focusProc.running=false; state.finishFocus(6,0,"")
 assert.match(state.focusError,/image cache is full/)
 assert.equal(state.openedProc.running,false); assert.equal(state.completed,0)
})
test("an unavailable file lease keeps the screenshot and gives a recovery action", () => {
 const state=focusService()
 state.pressAction({key:"100-1",app:"Screenshot",fileAction:"screenshot-buttons",preview:"",revision:SHOWN},0)
 state.focusProc.running=false; state.finishFocus(7,0,"")
 assert.match(state.focusError,/file leases are unavailable/)
 assert.equal(state.openedProc.running,false); assert.equal(state.completed,0)
})
test("a full-size preparation failure explains why the preview opened and keeps the screenshot", () => {
 for(const index of [0,1]) {
  const state=focusService()
  state.pressAction({key:"100-1",app:"Screenshot",fileAction:"screenshot-buttons",preview:"",revision:SHOWN},index)
  state.focusProc.running=false; state.finishFocus(0,0,"full-size-preview")
  assert.match(state.focusError,/full-size screenshot/)
  assert.equal(state.openedProc.running,false)
  assert.equal(state.completed,0)
 }
})
test("explicit screenshot Open retains the row when no picture can be opened", () => {
 const row={key:"100-1", app:"Screenshot", fileAction:"screenshot-buttons", preview:"",revision:SHOWN}
 for(const code of [2,4]) {
  const state=focusService()
  state.pressAction(row,0)
  state.focusProc.running=false
  state.finishFocus(code,0,"revision "+SHOWN)
  assert.match(state.focusError,/original and saved preview are unavailable/)
  assert.equal(state.focusProc.running,false)
  assert.equal(state.openedProc.running,false)
  assert.equal(state.completed,0)
 }
 const state=focusService()
 state.pressAction({...row,revision:""},0)
 assert.match(state.focusError,/original and saved preview are unavailable/)
 assert.equal(state.focusProc.running,false)
})
test("failed image open retains history for retry, including exit code 3", () => {
 for(const code of [1,3,124,127]) {
  const state=focusService(); state.focusNotification({key:"100-1",app:"omarchy-action",file:"/tmp/a.png",preview:"file:///s/images/100-1-preview.png",fileAction:"edit-screenshot",revision:SHOWN})
  assert.deepEqual(Array.from(state.focusProc.command),["timeout","--kill-after=1s","20s","bash","/plugin/bin/open-notification-image","edit-screenshot","100-1",SHOWN])
  state.focusProc.running=false; state.finishFocus(code,0,"")
  assert.equal(state.removed.length,0); assert.equal(state.completed,0); assert.match(state.focusError,/Could not open the image/)
 }
})
test("a refused picture or nothing to open focuses the sending app without an error", () => {
 for(const code of [2,4]) {
  const state=focusService(); state.focusNotification({key:"100-1",app:"Vivaldi",file:"/tmp/a.png",preview:"file:///s/images/100-1-preview.png",revision:SHOWN})
  state.focusProc.running=false; state.finishFocus(0,0,"unavailable")
  assert.equal(state.focusProc.command[4],"/plugin/bin/open-notification-image")
  state.focusProc.running=false; state.finishFocus(code,0,"")
  assert.deepEqual(Array.from(state.focusProc.command),["timeout","--kill-after=1s","5s","bash","/plugin/bin/focus-notification-app","/omarchy","Vivaldi"])
  assert.equal(state.focusError,""); assert.equal(state.removed.length,0)
  // No window is the quiet "no window" result, not an image error.
  state.focusProc.running=false; state.finishFocus(3,0,"")
  assert.equal(state.focusError,""); assert.equal(state.rowAction,null); assert.equal(state.removed.length,0)
 }
})
// After the opener opened nothing, the app focus that follows removes the
// row only as the version the opener answered for; without one it stays. A
// click on a row without a picture also removes only its own revision.
test("the app focus after a refused or missing picture removes only the row version the opener named", () => {
 const revision=SHOWN,row={key:"100-1",app:"Vivaldi",file:"/tmp/a.png",preview:"file:///s/images/100-1-preview.png",revision}
 const focusAfter=(code,output)=>{
  const state=focusService(); state.focusNotification(row)
  state.focusProc.running=false; state.finishFocus(0,0,"unavailable")
  assert.equal(state.focusProc.command[4],"/plugin/bin/open-notification-image")
  state.focusProc.running=false; state.finishFocus(code,0,output)
  assert.equal(state.focusProc.command[4],"/plugin/bin/focus-notification-app")
  state.focusProc.running=false; state.finishFocus(0,0,"")
  assert.equal(state.completed,1); assert.equal(state.removed.length,0)
  return state
 }
 for(const code of [2,4]) {
  assert.deepEqual(Array.from(focusAfter(code,`revision ${revision}\n`).openedProc.command),["helper","opened","100-1",revision],String(code))
  for(const output of ["","revision","revision "+revision.toUpperCase(),"revision "+revision+"0","original "+revision])
   assert.equal(focusAfter(code,output).openedProc.running,false,`${code} ${output}`)
 }
 // The same click again starts without a revision from the last one.
 const again=focusAfter(4,`revision ${revision}`)
 again.focusNotification({...row,preview:""})
 again.focusProc.running=false; again.finishFocus(0,0,"unavailable")
 again.focusProc.running=false; again.finishFocus(0,0,"")
 assert.deepEqual(Array.from(again.removed),[])
 assert.deepEqual(Array.from(again.openedQueue[0]),["100-1",revision])
 // No picture, or the app chosen directly: remove the clicked revision.
 for(const useDefault of [undefined,false]) {
  const plain=focusService(); plain.focusNotification({...row,preview:""},useDefault)
  if(useDefault===undefined) { plain.focusProc.running=false; plain.finishFocus(0,0,"unavailable") }
  assert.equal(plain.focusProc.command[4],"/plugin/bin/focus-notification-app")
  plain.focusProc.running=false; plain.finishFocus(0,0,"")
  assert.deepEqual(Array.from(plain.removed),[]); assert.deepEqual(Array.from(plain.openedProc.command),["helper","opened","100-1",revision])
 }
})

// The opener answers 5 when the row changed after the panel showed it:
// nothing opens, nothing is removed, no app is focused, and the panel reloads.
test("a click on a row that changed since it was shown opens and removes nothing and reloads the panel", () => {
 const state=focusService()
 state.focusNotification({key:"100-1",app:"Vivaldi",file:"/tmp/a.png",preview:"file:///s/images/100-1-preview.png",revision:SHOWN})
 state.focusProc.running=false; state.finishFocus(0,0,"unavailable")
 const opener=Array.from(state.focusProc.command)
 assert.equal(opener[4],"/plugin/bin/open-notification-image")
 state.focusProc.running=false; state.finishFocus(5,0,"")
 assert.deepEqual(Array.from(state.focusProc.command),opener,"no app focus ran")
 assert.equal(state.loads,1);assert.equal(state.removed.length,0);assert.equal(state.openedProc.running,false)
 assert.equal(state.completed,0);assert.equal(state.focusError,"");assert.equal(state.rowAction,null)
})

// The queue of `opened` calls on Service.qml's own openedProc handlers, with
// the real removal bookkeeping.
function openedService() {
 const {processFixture}=require("./qml-process.cjs")
 const source=fs.readFileSync(path.join(__dirname,"../Service.qml"),"utf8")
 const state=vm.createContext({entries:[],unreadSource:[],removedKeys:{},quietRemovalKeys:{},archiveRevision:0,
  drainingRemovalBatches:[],drainingRemovalCount:0,removalError:"",loadError:"",helperUnavailable:false,openedQueue:[],
  pendingRemovalKeys:[],activeRemovalKeys:[],removeBatchSize:200,removeQueueLimit:20000,removeProc:{running:false,command:[]},
  watchProc:{launched:true,running:true,writes:[],write(data){this.writes.push(data)}},
  FoamyNative:require("./qml-process.cjs").loadJs("kit/FoamyNative.js"),
  released:[],resets:0,warnings:[],commands:[],console:{warn(...args){state.warnings.push(args.join(" "))}},
  helperRemovedKeys:{},removeErrors:{text:""},loads:0,load(){state.loads++},
  releaseNotificationActions(keys){state.released.push(...keys)},entriesReset(){state.resets++},
  storeCommand(args){return ["helper"].concat(args)}})
 state.root=state
 for(const name of ["removeOpened","startOpened","finishOpened","removedByHelper","acknowledgeRemoved","retireRemovalBatches","visibleEntries","storeUnavailable",
  "remove","removeMany","startRemoval","finishRemoval"]) {
  const start=source.indexOf(`  function ${name}(`);assert.notEqual(start,-1,name)
  vm.runInContext(source.slice(start,source.indexOf("\n  }",start)+4),state)
 }
 const output={text:""}
 state.openedProc=processFixture(source,"openedProc",state,{key:"",openedOutput:output})
 Object.defineProperty(state.openedProc,"command",{get(){return this._command},set(value){this._command=Array.from(value);state.commands.push(this._command)}})
 // Ends the running `opened` call with this output.
 state.finish=(code,text,status=0)=>{ assert.equal(state.openedProc.running,true,"no opened call runs"); output.text=text; state.openedProc.exit(code,status) }
 return state
}

test("opened calls run one at a time in order, and a confirmed removal updates the panel and Foamy without writing the archive again", () => {
 const state=openedService(),a="0".repeat(64),b="1".repeat(64),c="2".repeat(64)
 state.entries=[{key:"100-1"},{key:"100-2"},{key:"100-3"}];state.unreadSource=[{key:"100-1"},{key:"100-3"}]
 state.removeOpened("100-1",a);state.removeOpened("100-2",b);state.removeOpened("100-3",c)
 // One call runs; the others wait.
 assert.deepEqual(state.commands,[["helper","opened","100-1",a]])
 state.finish(0,'{"ok":true,"removed":true}\n')
 assert.deepEqual(Array.from(state.entries,row=>row.key),["100-2","100-3"]);assert.deepEqual(Array.from(state.unreadSource,row=>row.key),["100-3"])
 assert.deepEqual(state.released,["100-1"]);assert.deepEqual(state.watchProc.writes,["r"]);assert.equal(state.archiveRevision,1)
 assert.deepEqual(Array.from(state.drainingRemovalBatches,batch=>Array.from(batch)),[["100-1"]]);assert.equal(state.resets,1)
 // No second archive write: no `remove` started.
 assert.deepEqual(state.removeProc.command,[]);assert.equal(state.removalError,"")
 // The next entry starts with its own key (another waits behind it), and
 // that row goes.
 assert.deepEqual(state.commands[1],["helper","opened","100-2",b])
 state.finish(0,'{"ok":true,"removed":true}')
 assert.deepEqual(Array.from(state.entries,row=>row.key),["100-3"]);assert.deepEqual(state.released,["100-1","100-2"])
 // A changed row stays without an error.
 assert.deepEqual(state.commands[2],["helper","opened","100-3",c])
 state.finish(0,'{"ok":true,"removed":false}')
 assert.deepEqual(Array.from(state.entries,row=>row.key),["100-3"]);assert.equal(state.removalError,"")
 assert.deepEqual(state.released,["100-1","100-2"])
 assert.equal(state.openedProc.running,false);assert.equal(state.commands.length,3)
 // A key whose finished dismissal waits for the watcher is left alone.
 state.removeOpened("100-2",b);state.finish(0,'{"ok":true,"removed":true}')
 assert.deepEqual(state.released,["100-1","100-2"]);assert.equal(state.archiveRevision,2)
})

// Foamy's copy goes once when `opened` and a dismissal of the same row
// overlap, whichever ends first and however the dismissal ends.
test("a removal opened confirms during a dismissal of the same row releases Foamy's copy once", () => {
 const a="0".repeat(64)
 for(const dismissal of [0,1]) {
  // `opened` ends first: the dismissal running (or waiting) ends it.
  for(const waiting of [false,true]) {
   const state=openedService()
   state.entries=[{key:"100-1"},{key:"100-2"}]
   if(waiting) { state.remove("100-2"); state.removeProc.running=true }
   state.remove("100-1")
   state.removeOpened("100-1",a);state.finish(0,'{"ok":true,"removed":true}')
   assert.deepEqual(state.released,[])
   if(waiting) { state.removeProc.running=false;state.finishRemoval(0,0);state.released.length=0 }
   assert.deepEqual(Array.from(state.activeRemovalKeys),["100-1"])
   state.removeProc.running=false;state.finishRemoval(dismissal,0)
   assert.deepEqual(state.released,["100-1"],`dismissal ${dismissal} waiting ${waiting}`)
   assert.equal(state.removedKeys["100-1"],true);assert.deepEqual(Array.from(state.entries,row=>row.key),waiting?[]:["100-2"])
   // The row is gone: no dismissal error, and no reload to bring it back.
   assert.equal(state.removalError,"");assert.equal(state.loads,0)
   assert.deepEqual(Object.keys(state.helperRemovedKeys),[])
  }
  // The dismissal ends first.
  const state=openedService()
  state.entries=[{key:"100-1"}]
  state.remove("100-1");state.removeOpened("100-1",a)
  state.removeProc.running=false;state.finishRemoval(dismissal,0)
  state.finish(0,dismissal?'{"ok":true,"removed":true}':'{"ok":true,"removed":false}')
  assert.deepEqual(state.released,["100-1"],`dismissal ${dismissal} first`)
 }
})

test("a watcher acknowledgement before the opened reply releases the key once", () => {
 const state=openedService()
 state.remove("100-1")
 state.removeOpened("100-1",SHOWN)
 state.removeProc.running=false
 state.finishRemoval(0,0)
 state.retireRemovalBatches(false)
 state.finish(0,'{"removed":true}')
 assert.deepEqual(state.released,["100-1"])
})

test("a confirmed pending removal settles when another operation loses the helper", () => {
 const state=openedService()
 state.remove("100-1")
 state.removeMany(["100-2","100-3"])
 state.removeOpened("100-2",SHOWN)
 state.finish(0,'{"removed":true}')
 state.storeUnavailable(127)
 state.removeProc.running=false
 state.finishRemoval(0,0)
 assert.deepEqual(state.released,["100-1","100-2"])
 assert.deepEqual(Array.from(state.pendingRemovalKeys),[])
 assert.equal(state.removedKeys["100-3"],undefined)
})

test("opening a picture keeps the dismissal error while the next batch runs", () => {
 const state=openedService()
 state.remove("100-1")
 state.remove("100-2")
 state.removeProc.running=false
 state.finishRemoval(1,0)
 state.removeOpened("100-3",SHOWN)
 assert.match(state.removalError,/Could not dismiss/)
})

// A new round of removals starts without the error of the last one.
test("an opened call started from an idle queue clears the last removal error", () => {
 const state=openedService(),a="0".repeat(64)
 state.entries=[{key:"100-1"},{key:"100-2"},{key:"100-3"}]
 state.removeOpened("100-1",a);state.finish(1,"")
 assert.match(state.removalError,/Could not dismiss/)
 state.removeOpened("100-2",a)
 assert.equal(state.removalError,"")
 // Behind a running call the error of that round stays until it ends.
 state.removalError="Could not dismiss notifications. Try again.";state.removeOpened("100-3",a)
 assert.match(state.removalError,/Could not dismiss/)
 state.finish(0,'{"ok":true,"removed":true}');state.finish(0,'{"ok":true,"removed":true}')
 assert.deepEqual(Array.from(state.entries,row=>row.key),["100-1"]);assert.match(state.removalError,/Could not dismiss/)
})

test("a failed opened call shows the removal error and the queue goes on; a full queue refuses with the error", () => {
 const state=openedService(),a="0".repeat(64)
 state.entries=[{key:"100-1"},{key:"100-2"},{key:"100-3"}]
 state.removeOpened("100-1",a);state.removeOpened("100-2",a);state.removeOpened("100-3",a)
 // A failed exit that still prints removed:true removes nothing.
 state.finish(1,'{"ok":true,"removed":true}')
 assert.equal(state.entries.length,3);assert.deepEqual(state.released,[]);assert.match(state.removalError,/Could not dismiss/)
 assert.deepEqual(state.commands[1],["helper","opened","100-2",a])
 // A start that fails (running -> false only) settles and starts the next.
 state.openedProc.failStart()
 assert.deepEqual(state.commands[2],["helper","opened","100-3",a]);assert.equal(state.openedProc.running,true)
 // An unparsable reply is a failure too.
 state.removalError="";state.finish(0,"not JSON")
 assert.match(state.removalError,/Could not dismiss/);assert.equal(state.openedProc.running,false)
 // At most 100 wait behind the running call.
 state.removalError="";state.removeOpened("200-0",a)
 for(let i=1;i<=100;i++) state.removeOpened(`200-${i}`,a)
 assert.equal(state.openedQueue.length,100);assert.equal(state.removalError,"")
 state.removeOpened("300-1",a)
 assert.equal(state.openedQueue.length,100);assert.match(state.removalError,/Could not dismiss/)
 assert.equal(state.openedQueue.some(([key])=>key==="300-1"),false)
})

test("when the helper is unavailable the opened queue empties and says why", () => {
 const state=openedService(),a="0".repeat(64)
 state.removeOpened("100-1",a);state.removeOpened("100-2",a);state.removeOpened("100-3",a)
 state.finish(127,"")
 assert.equal(state.helperUnavailable,true);assert.equal(state.openedQueue.length,0);assert.equal(state.openedProc.running,false)
 assert.equal(state.removalError,state.FoamyNative.UNAVAILABLE_TEXT);assert.equal(state.commands.length,1)
 state.removalError="";state.removeOpened("100-4",a)
 assert.equal(state.openedQueue.length,0);assert.equal(state.removalError,state.FoamyNative.UNAVAILABLE_TEXT);assert.equal(state.commands.length,1)
})

test("only a two-argument Tensaku image action survives as a fixed intent, including migration", t => {
 const f=fixture(t),timestamp=Date.now(),file="/tmp/screenshot with spaces.png"
 const commands=[["tensaku-edit",file],["/usr/bin/tensaku-edit",file],["tensaku-edit",file,"extra"],["/tmp/tensaku-edit",file],["bash","-c","tensaku-edit",file],["other-editor",file],["tensaku-edit","/tmp/a.desktop"]]
 for(let i=0;i<commands.length;i++) fs.writeFileSync(path.join(f.source,`${timestamp}-${i}.json`),JSON.stringify({timestamp,app:"omarchy-action",execArgv:JSON.stringify(commands[i])}))
 f.run("sync")
 let rows=f.run("list"),byKey=new Map(rows.map(row=>[row.key,row]))
 assertDisarmed(rows)
 assert.deepEqual(commands.map((_,i)=>byKey.get(`${timestamp}-${i}`).fileAction),["edit-screenshot","edit-screenshot","","","","",""])
 // Upgrading an unchanged source must add the intent without requiring a new notification.
 fs.writeFileSync(f.archive,rows.map(({fileAction,...row})=>JSON.stringify(row)).join("\n")+"\n")
 f.run("sync"); assert.equal(f.run("list").filter(row=>row.fileAction==="edit-screenshot").length,2)
 // An old archive with argv migrates, while an already disarmed archive cannot guess the editor.
 fs.writeFileSync(f.archive,JSON.stringify({key:`${timestamp}-99`,timestamp,execArgv:JSON.stringify(commands[0])})+"\n")
 f.run("backfill"); rows=f.run("list"); assertDisarmed(rows)
 assert.equal(rows[0].fileAction,"edit-screenshot")
 // Pictures are off in this fixture, so no copy was accepted and nothing opens.
 assert.equal(rows[0].preview,""); assert.equal(Model.fileCommand(rows[0]),null)
})

// A store holding archive rows the way ingest writes them, for the opener and
// the helper's `picture` command; `picture(key, fields)` adds one row whose
// preview copy was accepted unless `preview` says otherwise. `named` is the
// images directory as the helper names it from its environment.
function pictureStore(temp,store=path.join(temp,"a store"),named=path.join(store,"images")) {
 const images=path.join(store,"images"),rows=[]
 fs.mkdirSync(images,{recursive:true,mode:0o700})
 const sha=data=>require("node:crypto").createHash("sha256").update(data).digest("hex")
 return { store, images, sha,
  copy(key) { return path.join(images,`${key}-preview.png`) },
  // Each row's revision as `list` gives it to the panel.
  revisions() {
   const result=helper.spawnSync(["list","10000"],{env:{...process.env,HOME:temp,NC_STORE:store},encoding:"utf8",maxBuffer:64*1024*1024})
   assert.equal(result.status,0,result.stderr)
   return new Map(JSON.parse(result.stdout).map(row=>[row.key,row.revision]))
  },
  picture(key,fields={}) {
   const copy=path.join(images,`${key}-preview.png`)
   fs.writeFileSync(copy,"normalized copy")
   rows.push({key,imageFormat:1,timestamp:Date.now(),app:"omarchy-action",preview:`file://${named}/${key}-preview.png`,file:"",fileAction:"edit-screenshot",previewDigest:sha("normalized copy"),...fields})
   fs.writeFileSync(path.join(store,"archive.jsonl"),rows.map(row=>JSON.stringify(row)).join("\n")+"\n")
   return copy
  } }
}

test("the opener gives programs private snapshots, selects a cached preview for changed originals, and takes no path", async t => {
 // Canonical, as the helper names an original.
 const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"notification-image-open-")))
 t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
 const p=pictureStore(temp),store=p.store,marker=path.join(temp,"opened"),originals=path.join(temp,"sender files")
 fs.mkdirSync(originals)
 const original=(name,data="original picture")=>{ const file=path.join(originals,name); fs.writeFileSync(file,data); return file }
 const accepted=p.sha("original picture")
 const file=original("shot one.png")
 p.picture("100-1",{file,fileDigest:accepted})
 // Replaced by another picture, by a link to identical bytes, deleted, grown past the bound.
 p.picture("100-2",{file:original("two.png","another valid picture"),fileDigest:accepted})
 const target=original("target.png");fs.symlinkSync(target,path.join(originals,"three.png"))
 p.picture("100-3",{file:path.join(originals,"three.png"),fileDigest:accepted})
 p.picture("100-4",{file:path.join(originals,"deleted.png"),fileDigest:accepted})
 const big=Buffer.alloc(5*1024*1024+1,1)
 p.picture("100-5",{file:original("big.png",big),fileDigest:p.sha(big)})
 // A row written before digests (and one with a non-picture path) opens the copy.
 p.picture("100-6",{file:original("old.png")})
 p.picture("100-7",{file:original("notes.txt"),fileDigest:accepted})
 // No accepted preview, no copy left, a linked copy: nothing opens.
 p.picture("100-8",{file:original("rejected.png"),fileDigest:accepted,preview:""})
 fs.rmSync(p.picture("100-9",{file:original("gone copy.png","changed"),fileDigest:accepted}))
 const linked=p.picture("100-10",{file:original("linked copy.png","changed"),fileDigest:accepted})
 fs.rmSync(linked);fs.symlinkSync(target,linked)
 // Without its copy a row opens nothing, even with an unchanged original.
 fs.rmSync(p.picture("100-11",{file:original("unchanged without copy.png"),fileDigest:accepted}))
 // `sub/link/..` reaches another directory through the link for the kernel,
 // but a viewer collapses it by name: the copy, never that path.
 fs.mkdirSync(path.join(originals,"real/inner"),{recursive:true});fs.mkdirSync(path.join(originals,"sub"))
 fs.symlinkSync(path.join(originals,"real/inner"),path.join(originals,"sub/link"))
 fs.writeFileSync(path.join(originals,"real/dotted.png"),"original picture")
 p.picture("100-12",{file:path.join(originals,"sub")+"/link/../dotted.png",fileDigest:accepted})
 p.picture("100-13",{file:originals+"/./target.png",fileDigest:accepted})
 // A C1 control character (U+0085) in the name.
 p.picture("100-14",{file:original("next\u0085line.png"),fileDigest:accepted})
 // Another row's archived copy named as an original, directly or through a
 // linked parent: never editable, only this row's own copy.
 const other=p.copy("100-1")
 fs.symlinkSync(p.images,path.join(temp,"images link"))
 p.picture("100-15",{file:other,fileDigest:p.sha("normalized copy")})
 p.picture("100-16",{file:path.join(temp,"images link","100-1-preview.png"),fileDigest:p.sha("normalized copy")})
 // An unchanged original that is not a screenshot opens, but never in the editor.
 const notShot=original("not a screenshot.png")
 p.picture("100-17",{file:notShot,fileDigest:accepted,fileAction:""})
 // An empty component: the kernel reads `//dir` and `a//b` as `/dir` and
 // `a/b`, but Qt reads `//var/…` as host `var` and `///…` as no file.
 p.picture("100-18",{file:"/"+file,fileDigest:accepted})
 p.picture("100-19",{file:"//"+file,fileDigest:accepted})
 p.picture("100-20",{file:originals+"//shot one.png",fileDigest:accepted})
 // A hard link outside the store to a cached copy, of another row and of the
 // same row, and an original that has a second name: the copy, never editable.
 fs.linkSync(other,path.join(originals,"hard other.png"))
 p.picture("100-21",{file:path.join(originals,"hard other.png"),fileDigest:p.sha("normalized copy")})
 p.picture("100-22",{file:path.join(originals,"hard own.png"),fileDigest:p.sha("normalized copy")})
 fs.linkSync(p.copy("100-22"),path.join(originals,"hard own.png"))
 fs.linkSync(original("two names.png"),path.join(temp,"second name.png"))
 p.picture("100-23",{file:path.join(originals,"two names.png"),fileDigest:accepted})
 // A store file outside images/ is no original either.
 fs.writeFileSync(path.join(store,"outside images.png"),"original picture")
 p.picture("100-24",{file:path.join(store,"outside images.png"),fileDigest:accepted})
 // The row is chosen by its key field: an earlier row naming the key in its
 // text (with an unchanged original) is not it.
 p.picture("100-25",{file:original("decoy.png"),fileDigest:accepted,summary:"100-26",body:'{"key":"100-26"} "key":"100-26"'})
 p.picture("100-26",{file:original("changed 26.png","changed"),fileDigest:accepted})
 // Names that lead to another file in each process: through the working
 // directory (the helper and the opener run in temp), a link to /proc, or
 // an open directory (/dev/fd/3).
 p.picture("100-27",{file:"/proc/self/cwd/sender files/shot one.png",fileDigest:accepted})
 fs.symlinkSync("/proc",path.join(temp,"proc link"))
 p.picture("100-28",{file:path.join(temp,"proc link/self/cwd/sender files/shot one.png"),fileDigest:accepted})
 p.picture("100-29",{file:"/dev/fd/3/shot one.png",fileDigest:accepted})
 // U+FFFD, which the opener refuses (jq's reading of bytes that are not UTF-8).
 p.picture("100-30",{file:original("re\ufffdplaced.png"),fileDigest:accepted})
 // A link to a place that names another file in each process: the original
 // by the canonical path of the file hashed, never the alias a viewer would
 // resolve in its own working directory or open files.
 fs.symlinkSync("/proc/self/cwd",path.join(temp,"cwd link"))
 p.picture("100-31",{file:path.join(temp,"cwd link/sender files/shot one.png"),fileDigest:accepted})
 fs.symlinkSync("/dev/fd/3",path.join(temp,"fd link"))
 p.picture("100-32",{file:path.join(temp,"fd link/shot one.png"),fileDigest:accepted})
 // An original that stays under /dev (not through /proc): never opened.
 const shm=fs.mkdtempSync("/dev/shm/notification-image-");t.after(()=>fs.rmSync(shm,{recursive:true,force:true}))
 fs.writeFileSync(path.join(shm,"shot.png"),"original picture")
 p.picture("100-33",{file:path.join(shm,"shot.png"),fileDigest:accepted})
 // Only these stubs and the launcher's own tools are on PATH, so an installed
 // omasnap, tensaku-edit or xdg-open is never chosen (or started).
 const bin=path.join(temp,"bin");fs.mkdirSync(bin)
 for(const name of ["sleep","setsid","jq"]) fs.symlinkSync("/usr/bin/"+name,path.join(bin,name))
 for(const program of ["omasnap","xdg-open"]) fs.writeFileSync(path.join(bin,program),`#!/bin/bash\nprintf "%s\\n%s" ${program} "$1" > "$MARKER"\nexit "\${OPEN_CODE:-0}"\n`,{mode:0o755})
 const helper=path.join(require("./helper.cjs").picturePlugin(temp),"bin/open-notification-image")
 // Synthetic image processors keep this path-selection test independent of ImageMagick.
 fs.writeFileSync(path.join(bin,"file"),'#!/bin/bash\n/usr/bin/cat >/dev/null; echo image/png\n',{mode:0o755})
 fs.writeFileSync(path.join(bin,"magick"),'#!/bin/bash\n/usr/bin/cat; printf " normalized"\n',{mode:0o755})
 const snapshot = data => path.join(store,"viewed-images",p.sha(data)+".png")
 const full = snapshot("original picture normalized"), cached = snapshot("normalized copy")
 const openedEditor = () => {
  const [name, input] = opened().split("\n")
  assert.equal(name,"omasnap")
  assert.equal(path.dirname(path.dirname(input)),path.join(store,"opened-images"))
  assert.equal(path.basename(input),"input.png")
  assert.equal(fs.readFileSync(input,"utf8"),"original picture normalized")
 }
 const run=(args,extra={})=>{
  fs.rmSync(marker,{force:true})
  return spawnSync("/usr/bin/bash",[helper,...args],{cwd:temp,env:{...process.env,HOME:temp,PATH:bin,MARKER:marker,NC_STORE:store,...extra},encoding:"utf8",timeout:4000})
 }
 const opened=()=>fs.existsSync(marker)?fs.readFileSync(marker,"utf8"):"nothing"
 // A click hands over the revision the panel shows (from `list`).
 const shown=p.revisions()
 const click=(intent,key,extra)=>run([intent,key,shown.get(key)||SHOWN],extra)
 assert.equal(click("view-image","100-1").status,0);assert.equal(opened(),`xdg-open\n${full}`)
 assert.equal(click("edit-screenshot","100-1").status,0);openedEditor()
 for(const key of ["100-2","100-3","100-4","100-5","100-6","100-7","100-12","100-13","100-14","100-15","100-16",
  "100-18","100-19","100-20","100-21","100-22","100-23","100-24","100-26","100-27","100-28","100-30","100-33"]) {
  for(const intent of ["edit-screenshot","view-image"]) {
   const result=click(intent,key)
   assert.equal(result.status,0,`${key} ${result.stderr}`);assert.equal(opened(),`xdg-open\n${cached}`,`${key} ${intent}`)
  }
 }
 for(const key of ["100-8","100-9","100-10","100-11","100-99"]) {
  assert.equal(click("edit-screenshot",key).status,4,key);assert.equal(opened(),"nothing",key)
 }
 // The helper itself: what may open, and that a key without a row opens nothing.
 // The revision names the row version the answer is for.
 const revisions=new Map()
 const directory=fs.openSync(originals,"r");t.after(()=>fs.closeSync(directory))
 const picture=key=>{
  const result=require("./helper.cjs").spawnSync(["picture",key,shown.get(key)||SHOWN],{cwd:temp,env:{...process.env,HOME:temp,NC_STORE:store,PATH:bin},encoding:"utf8",
   stdio:["ignore","pipe","pipe",directory]})
  assert.equal(result.status,0,result.stderr)
  const {revision,...reply}=JSON.parse(result.stdout)
  assert.match(revision,reply.file?/^[0-9a-f]{64}$/:/^$/,key);revisions.set(key,revision)
  return reply
 }
 assert.deepEqual(picture("100-1"),{ok:true,file:full,copy:false,edit:false})
 assert.deepEqual(picture("100-17"),{ok:true,file:full,copy:false,edit:false})
 for(const key of ["100-31","100-32"]) assert.deepEqual(picture(key),{ok:true,file:full,copy:false,edit:false},key)
 assert.equal(click("edit-screenshot","100-31").status,0);openedEditor()
 assert.equal(click("edit-screenshot","100-17").status,0);assert.equal(opened(),`xdg-open\n${full}`)
 for(const key of ["100-2","100-15","100-18","100-19","100-20","100-21","100-22","100-23","100-24","100-26","100-27","100-28","100-29","100-30","100-33"])
  assert.deepEqual(picture(key),{ok:true,file:cached,copy:true,edit:false},key)
 assert.deepEqual(picture("100-99"),{ok:true,file:"",copy:false,edit:false})
 assert.equal(new Set(revisions.values()).size,revisions.size)
 for(const [key,revision] of revisions) if(revision) assert.equal(revision,shown.get(key),key)
 // The opener says what it opened: the center keeps a row whose copy is open.
 assert.equal(click("view-image","100-1").stdout,`original ${revisions.get("100-1")}\n`)
 assert.equal(click("view-image","100-2").stdout,"copy\n")
 // A path from the caller is never taken; bad keys, intents and revisions are refused.
 const rev=shown.get("100-1")
 for(const args of [["view-image","100-1",file],["view-image","100-1",p.copy("100-1")],["view-image",file,rev],["view-image","100-1"],["view-image"],
  ["view-image","100-1",rev,file],["view-image","100-1",rev.toUpperCase()],["view-image","100-1",rev+"\n"],
  ["view-image","../x",rev],["view-image","100-1\n",rev],["arbitrary-command","100-1",rev],[]]) {
  assert.equal(run(args).status,2,JSON.stringify(args));assert.equal(opened(),"nothing",JSON.stringify(args))
 }
 // The program's own early failure is 1, never a refusal (2) or nothing to open (4).
 for(const code of ["2","3","4"]) assert.equal(click("view-image","100-1",{OPEN_CODE:code}).status,1)
 const unavailable=path.join(temp,"unavailable");fs.mkdirSync(unavailable)
 fs.symlinkSync("/usr/bin/jq",path.join(unavailable,"jq"))
 assert.equal(click("edit-screenshot","100-1",{PATH:unavailable}).status,127)
 // A long-lived editor must not hold the center's process or output pipes
 // open: spawnSync returns only after the launcher exited and its stdout and
 // stderr closed, so a launcher that waits for the editor hits the timeout.
 const pidFile=path.join(temp,"editor.pid")
 // The stub renames a finished file into place, so the test never reads a
 // half-written pid. An empty pid would read as 0, and kill(0) signals the
 // test's own process group.
 fs.writeFileSync(path.join(bin,"omasnap"),'#!/bin/bash\nprintf "%s" "$$" > "$PIDFILE.tmp" && /usr/bin/mv "$PIDFILE.tmp" "$PIDFILE"\nexec sleep 30\n',{mode:0o755})
 const deadline=Date.now()+2000
 const editorPid=()=>{
  const pid=Number(fs.readFileSync(pidFile,"utf8"))
  assert.ok(Number.isInteger(pid)&&pid>1,`the editor wrote an invalid pid ${pid}`)
  return pid
 }
 try {
  const result=spawnSync("/usr/bin/bash",[helper,"edit-screenshot","100-1",rev],{env:{...process.env,HOME:temp,PATH:bin,PIDFILE:pidFile,NC_STORE:store},encoding:"utf8",timeout:5000,detached:true})
  assert.equal(result.error,undefined);assert.equal(result.signal,null);assert.equal(result.status,0,result.stderr)
  // The editor still runs in its own session: killing the timed launcher's
  // process group (`timeout --kill-after=1s 5s`) must not kill the opened viewer.
  while(!fs.existsSync(pidFile)&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,20))
  assert.ok(fs.existsSync(pidFile),"the editor never started")
  try { process.kill(-result.pid,"SIGKILL") } catch(error) { if(error.code!=="ESRCH") throw error }
  await new Promise(resolve=>setTimeout(resolve,30))
  process.kill(editorPid(),0)
 } finally {
  // Stop the stub editor before the temporary directory goes, also when an
  // assertion failed.
  while(!fs.existsSync(pidFile)&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,20))
  // Never kill(0) here: a pid that is not valid already failed the test
  // above. An editor that already ended is fine; any other error is logged,
  // since a throw here would hide the assertion that failed.
  const pid=fs.existsSync(pidFile)?Number(fs.readFileSync(pidFile,"utf8")):0
  if(Number.isInteger(pid)&&pid>1) try { process.kill(pid,"SIGKILL") } catch(error) { if(error.code!=="ESRCH") console.error("could not stop the stub editor:",error) }
 }
})

// A click reads the archive one bounded line at a time: an archive far
// larger than the helper's address space still answers.
test("picture finds its row past an oversized archive line without buffering the archive", t => {
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"notification-picture-bound-"))
 t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
 const p=pictureStore(temp),copy=p.picture("100-1"),archive=path.join(p.store,"archive.jsonl")
 const row=fs.readFileSync(archive),shown=p.revisions().get("100-1")
 // 512 MiB of NUL bytes without a newline (sparse, so it takes no disk), then the row.
 fs.truncateSync(archive,0);fs.truncateSync(archive,512*1024*1024);fs.appendFileSync(archive,Buffer.concat([Buffer.from("\n"),row]))
 const [file,argv]=helper.command(["picture","100-1",shown])
 const result=spawnSync("/usr/bin/bash",["-c",'ulimit -v 262144 && exec "$@"',"bash",file,...argv],
  {env:{...process.env,HOME:temp,NC_STORE:p.store},encoding:"utf8",timeout:30000})
 assert.equal(result.status,0,result.stderr+result.stdout)
 const {revision,...reply}=JSON.parse(result.stdout)
 assert.deepEqual(fs.readFileSync(reply.file),fs.readFileSync(copy));assert.equal(reply.copy,true);assert.equal(reply.edit,false);assert.equal(revision,shown)
})

// A row of exactly 1 MiB (without its newline) is read; one byte longer is
// skipped, like any line past the bound.
test("picture reads an archive row of exactly 1 MiB and skips a longer one", t => {
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"notification-picture-row-"))
 t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
 const limit=1024*1024
 for(const [name,length,found] of [["exact",limit,true],["longer",limit+1,false]]) {
  const p=pictureStore(path.join(temp,name));p.picture("100-1",{body:""})
  const archive=path.join(p.store,"archive.jsonl"),row=JSON.parse(fs.readFileSync(archive,"utf8"))
  row.body="x".repeat(length-JSON.stringify(row).length)
  fs.writeFileSync(archive,JSON.stringify(row)+"\n");assert.equal(fs.statSync(archive).size,length+1)
  const result=helper.spawnSync(["picture","100-1",p.revisions().get("100-1")],{env:{...process.env,HOME:temp,NC_STORE:p.store},encoding:"utf8"})
  assert.equal(result.status,0,result.stderr)
  const output=JSON.parse(result.stdout).file
  if(found) assert.deepEqual(fs.readFileSync(output),fs.readFileSync(p.copy("100-1")),name); else assert.equal(output,"",name)
 }
})

// The helper names the copy by its canonical path: a store path from the
// environment with an empty component (XDG_STATE_HOME ending in "/") would
// make the opener refuse it.
test("the viewer snapshot opens when XDG_STATE_HOME ends in a slash", t => {
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"notification-picture-state-"))
 t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
 const state=path.join(temp,"state"),store=path.join(state,"omarchy-notification-center")
 // Ingest names the preview from the same environment, so the row has `//`.
 const p=pictureStore(temp,store,state+"//omarchy-notification-center/images")
 p.picture("100-1",{file:path.join(temp,"gone.png"),fileDigest:p.sha("original picture")})
 const env={...process.env,HOME:temp,XDG_STATE_HOME:state+"/"};delete env.NC_STORE
 const shown=p.revisions().get("100-1"),result=helper.spawnSync(["picture","100-1",shown],{env,encoding:"utf8"})
 assert.equal(result.status,0,result.stderr)
 const copy=path.join(fs.realpathSync(store),"viewed-images",p.sha("normalized copy")+".png")
 assert.equal(JSON.parse(result.stdout).file,copy)
 const bin=path.join(temp,"bin"),marker=path.join(temp,"opened");fs.mkdirSync(bin)
 for(const name of ["sleep","setsid","jq"]) fs.symlinkSync("/usr/bin/"+name,path.join(bin,name))
 fs.writeFileSync(path.join(bin,"xdg-open"),'#!/bin/bash\nprintf "%s" "$1" > "$MARKER"\n',{mode:0o755})
 const opened=spawnSync("/usr/bin/bash",[path.join(__dirname,"../bin/open-notification-image"),"view-image","100-1",shown],
  {env:{...env,PATH:bin,MARKER:marker},encoding:"utf8",timeout:4000})
 assert.equal(opened.status,0,opened.stderr);assert.equal(opened.stdout,"copy\n");assert.equal(fs.readFileSync(marker,"utf8"),copy)
})

// The test helper keeps the real home from the store helper, but not a
// temporary home that lies inside it (TMPDIR under the home folder).
test("the test helper keeps XDG dirs inside a temporary home within the real home", () => {
 const real=os.homedir(),temporary=path.join(real,"tmp","notification-test-home")
 const kept=helper.isolated({HOME:temporary,XDG_STATE_HOME:temporary+"/state/",XDG_CONFIG_HOME:path.join(real,".config")})
 assert.equal(kept.HOME,temporary);assert.equal(kept.XDG_STATE_HOME,temporary+"/state/");assert.equal(kept.XDG_CONFIG_HOME,undefined)
 const dropped=helper.isolated({HOME:real,XDG_STATE_HOME:path.join(real,".local/state")})
 assert.notEqual(dropped.HOME,real);assert.equal(dropped.XDG_STATE_HOME,undefined)
})

// The opener's own check of the helper's reply, with a stand-in helper next
// to a copy of the script: whatever the helper says, only an absolute,
// plain picture name of a regular file opens.
test("the opener refuses a reply it cannot open as named, checking bytes in the C locale without changing the viewer's locale", t => {
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"notification-image-reply-"))
 t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
 const hosttype=spawnSync("/usr/bin/bash",["-c","printf %s \"$HOSTTYPE\""],{encoding:"utf8"}).stdout
 const plugin=path.join(temp,"plugin/bin"),opener=path.join(plugin,"open-notification-image")
 fs.mkdirSync(path.join(plugin,hosttype),{recursive:true})
 fs.copyFileSync(path.join(__dirname,"../bin/open-notification-image"),opener)
 fs.writeFileSync(path.join(plugin,hosttype,"foamy-notification-center-helper"),'#!/bin/bash\nprintf "%s\\n" "$*" >> "$CALLS"\n[[ $# -eq 4 && $1 == picture && $2 == 100-1 && $4 == edit-screenshot && $3 == '+SHOWN+' ]] || exit 9\nif [[ -n ${REPLY_FILE:-} ]]; then /usr/bin/cat "$REPLY_FILE"; else printf "%s\\n" "$REPLY_JSON"; fi\nexit "${HELPER_EXIT:-0}"\n',{mode:0o755})
 fs.writeFileSync(path.join(plugin,"edit-notification-image"),'#!/bin/bash\nexec omasnap "$1"\n',{mode:0o755})
 const files=path.join(temp,"files");fs.mkdirSync(path.join(files,"sub"),{recursive:true})
 const picture=name=>{ const file=path.join(files,name); fs.writeFileSync(file,"picture"); return file }
 fs.mkdirSync(path.join(files,"opened-images","1-1"),{recursive:true})
 fs.mkdirSync(path.join(files,"viewed-images"))
 const plain=picture("opened-images/1-1/input.png"),viewed=picture("viewed-images/"+SHOWN+".png"),c1=picture("next\u0085line.png"),tab=picture("tab\tname.png")
 picture("notes.txt");fs.symlinkSync(plain,path.join(files,"link.png"));fs.mkdirSync(path.join(files,"folder.png"))
 const bin=path.join(temp,"bin"),marker=path.join(temp,"opened"),calls=path.join(temp,"calls");fs.mkdirSync(bin)
 for(const name of ["sleep","setsid","jq"]) fs.symlinkSync("/usr/bin/"+name,path.join(bin,name))
 for(const program of ["omasnap","xdg-open"]) fs.writeFileSync(path.join(bin,program),`#!/bin/bash\nprintf "%s\\n%s\\n%s" ${program} "$1" "\${LC_ALL:-}" > "$MARKER"\n`,{mode:0o755})
 const revision="0123456789abcdef".repeat(4)
 // `stdout` keeps what the last run printed; `options` adds to spawnSync's.
 let stdout=""
 const run=(reply,extra={},key="100-1",options={})=>{
  fs.rmSync(marker,{force:true})
  const result=spawnSync("/usr/bin/bash",[opener,"edit-screenshot",key,SHOWN],{env:{...process.env,HOME:temp,PATH:bin,MARKER:marker,CALLS:calls,LC_ALL:"C",NC_STORE:files,
   REPLY_JSON:typeof reply==="string"?reply:JSON.stringify({ok:true,copy:false,edit:true,revision,...reply}),...extra},encoding:"utf8",timeout:4000,...options})
  stdout=result.stdout
  return [result.status,fs.existsSync(marker)?fs.readFileSync(marker,"utf8"):"nothing"]
 }
 assert.deepEqual(run({file:plain}),[0,`omasnap\n${plain}\nC`])
 // A copy never goes to an editor, even if the reply allowed it.
 assert.deepEqual(run({file:viewed,copy:true}),[0,`xdg-open\n${viewed}\nC`])
 const alternate=picture("viewed-images/"+SHOWN+"-2.png")
 assert.deepEqual(run({file:alternate,copy:true}),[0,`xdg-open\n${alternate}\nC`])
 const outsideSlots=picture("viewed-images/"+SHOWN+"-17.png")
 assert.deepEqual(run({file:outsideSlots,copy:true}),[2,"nothing"])
 for(const file of ["relative.png",path.join(files,"notes.txt"),path.join(files,"sub")+"/../plain.png",
  files+"/./plain.png",path.join(files,"link.png"),path.join(files,"folder.png"),
  // An empty component: Qt reads `//dir/…` as a host and `///…` as no file.
  "/"+plain,"//"+plain,files+"//plain.png",files+"/sub//../plain.png"]) {
  assert.deepEqual(run({file}),[2,"nothing"],JSON.stringify(file))
 }
 // A name that leads elsewhere in each process (/proc/self/cwd, /dev/fd/N),
 // here to this very file.
 assert.deepEqual(run({file:"/proc/self/cwd/plain.png"},{},"100-1",{cwd:files}),[2,"nothing"])
 const directory=fs.openSync(files,"r")
 try { assert.deepEqual(run({file:"/dev/fd/3/plain.png"},{},"100-1",{stdio:["ignore","pipe","pipe",directory]}),[2,"nothing"]) }
 finally { fs.closeSync(directory) }
 // A file the opener may not read.
 const unreadable=picture("unreadable.png");fs.chmodSync(unreadable,0)
 assert.deepEqual(run({file:unreadable}),[2,"nothing"])
 for(const file of ["",path.join(files,"opened-images","2-2","input.png")]) assert.deepEqual(run({file},{},"100-1"),[4,"nothing"],file)
 // Opening nothing, it names the row version the helper answered for, for
 // the app focus that follows; without a row, none.
 assert.deepEqual(run(JSON.stringify({ok:false,error:"image cache is full"}),{HELPER_EXIT:"1"}),[6,"nothing"])
 assert.deepEqual(run(JSON.stringify({ok:false,error:"image cache leases unavailable"}),{HELPER_EXIT:"1"}),[7,"nothing"])
 assert.deepEqual(run({file:"relative.png"}),[2,"nothing"]);assert.equal(stdout,`revision ${revision}\n`)
 assert.deepEqual(run({file:""}),[4,"nothing"]);assert.equal(stdout,`revision ${revision}\n`)
 assert.deepEqual(run({file:"",revision:""}),[4,"nothing"]);assert.equal(stdout,"")
 assert.deepEqual(run({file:plain}),[0,`omasnap\n${plain}\nC`]);assert.equal(stdout,`original ${revision}\n`)
 assert.deepEqual(run({file:viewed,copy:true}),[0,`xdg-open\n${viewed}\nC`]);assert.equal(stdout,"edit-preview\n")
 assert.deepEqual(run({file:viewed,copy:true,edit:false,fullSizeUnavailable:true}),[0,`xdg-open\n${viewed}\nC`]);assert.equal(stdout,"full-size-preview\n")
 // Another revision than the one the panel showed: the row changed since,
 // and nothing opens (a file with it is a broken reply).
 const other="f".repeat(64)
 assert.deepEqual(run({file:"",revision:other}),[5,"nothing"]);assert.equal(stdout,"")
 for(const copy of [false,true]) assert.deepEqual(run({file:plain,copy,revision:other}),[1,"nothing"])
 // Even a readable valid PNG outside the helper's private output directories is refused.
 assert.deepEqual(run({file:picture("sender.png"),copy:true}),[2,"nothing"])
 // Only one object of the documented shape, whose path has no control
 // character (the substitution must not drop NUL or a trailing newline).
 const valid={ok:true,file:plain,copy:false,edit:true,revision}
 const json=reply=>JSON.stringify(reply)
 const without=name=>{ const rest={...valid}; delete rest[name]; return json(rest) }
 for(const reply of ["not JSON","",json({ok:false,error:"x"}),json({ok:true,file:3}),json(valid)+json(valid),json([valid]),"null",
  without("copy"),without("edit"),without("revision"),without("ok"),json({...valid,ok:"true"}),json({...valid,copy:"false"}),json({...valid,copy:0}),
  json({...valid,edit:"true"}),json({...valid,revision:revision.toUpperCase()}),json({...valid,revision:""}),json({...valid,file:"",revision:"x"}),
  json({...valid,file:plain+"\n"}),json({...valid,file:files+"/plain\u0000.png"}),json({...valid,file:"\n"}),json({...valid,file:tab}),json({...valid,file:c1}),
  json({...valid,file:plain+"\u007f"}),json({...valid,revision:revision+"\n"}),json({...valid,file:"",revision:revision+"\n"})]) {
  assert.deepEqual(run(reply),[1,"nothing"],reply)
 }
 // jq reads the reply as bytes: a raw NUL (which a shell variable drops),
 // or bytes that are not UTF-8 (which jq reads as U+FFFD), never open.
 fs.writeFileSync(path.join(files,"pl\ufffdain.png"),"picture")
 const replyFile=path.join(temp,"reply")
 const rawReply=(...parts)=>Buffer.concat(parts.map(part=>Buffer.from(part)))
 const rest=`","copy":false,"edit":true,"revision":"${revision}"}`
 for(const raw of [rawReply(`{"ok":true,"file":"${files}/plain`,[0],`.png${rest}`),rawReply(json(valid),[0]),
  rawReply(`{"ok":true,"file":"${files}/pl`,[0xff],`ain.png${rest}`)]) {
  fs.writeFileSync(replyFile,raw)
  assert.deepEqual(run("",{REPLY_FILE:replyFile}),[1,"nothing"],JSON.stringify(raw.toString("latin1")))
 }
 // The stand-in helper does print a raw reply as given.
 fs.writeFileSync(replyFile,json(valid))
 assert.deepEqual(run("",{REPLY_FILE:replyFile}),[0,`omasnap\n${plain}\nC`])
 // A helper that fails is a failure, whatever it printed.
 assert.deepEqual(run(json(valid),{HELPER_EXIT:"3"}),[1,"nothing"])
 // Under a Turkish locale `I` lowercases to a dotless ı: the check still
 // reads ".GIF" as a picture, and the viewer keeps the caller's locale.
 const locales=path.join(temp,"locales");fs.mkdirSync(locales)
 const made=spawnSync("localedef",["-i","tr_TR","-f","UTF-8",path.join(locales,"tr_TR.UTF-8")],{encoding:"utf8"})
 assert.ok(fs.existsSync(path.join(locales,"tr_TR.UTF-8")),`localedef could not make tr_TR.UTF-8: ${made.stderr}`)
 const turkish={LOCPATH:locales,LC_ALL:"tr_TR.UTF-8"}
 assert.equal(spawnSync("/usr/bin/bash",["-c","x=I; printf %s \"${x,,}\""],{env:{...process.env,...turkish},encoding:"utf8"}).stdout,"ı")
 assert.deepEqual(run({file:plain},turkish),[0,`omasnap\n${plain}\ntr_TR.UTF-8`])
 assert.deepEqual(run({file:c1},turkish),[1,"nothing"])
 // A key or intent that is not ASCII is refused before the helper runs, also
 // where the locale's ranges ([A-Za-z], [0-9]) take in é, ı or Arabic digits.
 fs.rmSync(calls,{force:true})
 spawnSync("localedef",["-i","en_US","-f","UTF-8",path.join(locales,"en_US.UTF-8")],{encoding:"utf8"})
 const english={LOCPATH:locales,LC_ALL:"en_US.UTF-8"}
 assert.equal(spawnSync("/usr/bin/bash",["-c",'[[ é =~ ^[A-Za-z]$ && ١ =~ ^[0-9]$ ]]'],{env:{...process.env,...english}}).status,0,
  "en_US.UTF-8 ranges no longer take in é and ١: this check would pass without the C locale")
 for(const key of ["stock-é","stock-ı","١-٢","stock-\u0085"]) {
  for(const locale of [english,turkish]) assert.deepEqual(run({file:plain},locale,key),[2,"nothing"],key)
 }
 assert.equal(fs.existsSync(calls),false,"the helper ran for a key that is not ASCII")
 const collated=picture("viewed-images/"+SHOWN+"-２.png")
 assert.deepEqual(run({file:collated,copy:true},english),[2,"nothing"])
 const session="opened-images/１-１"
 fs.mkdirSync(path.join(files,session))
 assert.deepEqual(run({file:picture(session+"/input.png")},english),[2,"nothing"])
 assert.deepEqual(run({file:alternate,copy:true},english),[0,`xdg-open\n${alternate}\n${english.LC_ALL}`])
})

// Opening the copy must not delete it: the real opener's reply goes through
// Service.qml's flow, whose removal is the helper's real `opened`, then the
// panel's own `remove` bookkeeping.
test("a click that opens the archived copy keeps the row and its copy; one that opens the original, or focuses the app in place of a missing copy, removes that row version only", t => {
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"notification-image-keep-"))
 t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
 const p=pictureStore(temp),original=path.join(temp,"shot.png")
 fs.writeFileSync(original,"original picture")
 const changedCopy=p.picture("100-1",{file:original,fileDigest:p.sha("changed since"),fileAction:""})
 const unchangedCopy=p.picture("100-2",{file:original,fileDigest:p.sha("original picture"),fileAction:""})
 // A row whose copy is gone: the opener opens nothing (exit 4) and the app is focused.
 fs.rmSync(p.picture("100-3",{file:original,fileDigest:p.sha("original picture"),fileAction:""}))
 const bin=path.join(temp,"bin");fs.mkdirSync(bin)
 for(const name of ["timeout","bash","sleep","setsid","jq"]) fs.symlinkSync("/usr/bin/"+name,path.join(bin,name))
 fs.writeFileSync(path.join(bin,"xdg-open"),"#!/bin/bash\nexit 0\n",{mode:0o755});fs.writeFileSync(path.join(bin,"omasnap"),"#!/bin/bash\nexit 0\n",{mode:0o755})
 fs.writeFileSync(path.join(bin,"file"),'#!/bin/bash\n/usr/bin/cat >/dev/null; echo image/png\n',{mode:0o755})
 fs.writeFileSync(path.join(bin,"magick"),'#!/bin/bash\nexec /usr/bin/cat\n',{mode:0o755})
 const env={...process.env,HOME:temp,NC_STORE:p.store}
 const keys=()=>{ const r=helper.spawnSync(["list"],{env,encoding:"utf8"}); assert.equal(r.status,0,r.stderr); return JSON.parse(r.stdout).map(row=>row.key).sort() }
 const rows=new Map(JSON.parse(helper.spawnSync(["list"],{env,encoding:"utf8"}).stdout).map(row=>[row.key,row]))
 const run=command=>spawnSync(command[0],command.slice(1),{env:{...env,PATH:bin},encoding:"utf8",timeout:8000})
 // `meanwhile` runs before the center reads the last reply: the opener's,
 // or the app focus's that follows an opener which opened nothing; `before`
 // between the click and the opener.
 function click(key,meanwhile=()=>{},before=()=>{}) {
  const state=focusService()
  state.pluginDir=path.resolve(__dirname,"..")
  state.storeCommand=args=>{ const [file,argv]=helper.command(args); return [file,...argv] }
  // Only the center's own `remove` writes here; a removal `opened` confirmed needs none.
  state.removeCalls=0
  state.remove=key=>{ state.removeCalls++; const r=helper.spawnSync(["remove",key],{env,encoding:"utf8"}); assert.equal(r.status,0,r.stderr); state.removed.push(key) }
  state.focusNotification(rows.get(key))
  state.focusProc.running=false; state.finishFocus(0,0,"unavailable")
  before()
  const result=run(Array.from(state.focusProc.command))
  assert.ok([0,4,5].includes(result.status),result.stderr)
  if(result.status===0) meanwhile()
  state.focusProc.running=false; state.finishFocus(result.status,0,result.stdout)
  if(result.status===4) {
   // The app focus runs a stub here: it succeeded.
   assert.equal(state.focusProc.command[4],state.pluginDir+"/bin/focus-notification-app")
   meanwhile()
   state.focusProc.running=false; state.finishFocus(0,0,"")
  }
  assert.equal(state.completed,result.status===5?0:1,key);assert.equal(state.focusError,"",key)
  if(state.openedProc.running) {
   const opened=run(Array.from(state.openedProc.command))
   state.openedProc.running=false; state.finishOpened(opened.status,0,opened.stdout)
  }
  assert.equal(state.removeCalls,0,key)
  return state
 }
 click("100-1")
 assert.ok(fs.existsSync(changedCopy),"opening the copy deleted it");assert.deepEqual(keys(),["100-1","100-2","100-3"])
 // The sender replaced the notification under the same key while its
 // original was opening: the newer row and its copy stay.
 const archive=path.join(p.store,"archive.jsonl")
 let replacements=0
 const replace=key=>()=>{ const body=`a newer notification ${++replacements}`
  fs.writeFileSync(archive,fs.readFileSync(archive,"utf8").split("\n").filter(Boolean)
   .map(line=>{ const row=JSON.parse(line); return JSON.stringify(row.key===key?{...row,body}:row) }).join("\n")+"\n") }
 const newer=key=>{
  const row=JSON.parse(helper.spawnSync(["list"],{env,encoding:"utf8"}).stdout).find(row=>row.key===key)
  assert.equal(row.body,`a newer notification ${replacements}`,key);rows.set(key,row)
 }
 // Replaced between the click and the helper's read: the helper answers for
 // the row shown only, so nothing opens or goes, and the panel reloads.
 const focused=focusService()
 focused.focusNotification(rows.get("100-2"),false)
 replace("100-2")()
 focused.focusProc.running=false
 focused.finishFocus(0,0,"")
 assert.deepEqual(Array.from(focused.openedProc.command),["helper","opened","100-2",rows.get("100-2").revision])
 const opened=helper.spawnSync(Array.from(focused.openedProc.command).slice(1),{env,encoding:"utf8"})
 assert.equal(opened.status,0,opened.stderr)
 assert.equal(JSON.parse(opened.stdout).removed,false)
 assert.deepEqual(Array.from(focused.removed),[])
 newer("100-2")
 const early=click("100-2",()=>{},replace("100-2"))
 assert.equal(early.loads,1);assert.equal(early.removed.length,0);assert.equal(early.openedProc.running,false)
 assert.equal(early.focusProc.command[4],path.resolve(__dirname,"..")+"/bin/open-notification-image","no app focus ran")
 assert.ok(fs.existsSync(unchangedCopy));assert.deepEqual(keys(),["100-1","100-2","100-3"]);newer("100-2")
 const replaced=click("100-2",replace("100-2"))
 assert.equal(replaced.removed.length,0);assert.ok(fs.existsSync(unchangedCopy),"the newer row's copy was deleted")
 assert.deepEqual(keys(),["100-1","100-2","100-3"]);newer("100-2")
 // Opened again, unchanged: that version goes.
 assert.deepEqual(Array.from(click("100-2").removed),["100-2"])
 assert.equal(fs.existsSync(unchangedCopy),false);assert.deepEqual(keys(),["100-1","100-3"])
 // The same for the app focus in place of a missing copy.
 assert.equal(click("100-3",replace("100-3")).removed.length,0)
 assert.deepEqual(keys(),["100-1","100-3"]);newer("100-3")
 assert.deepEqual(Array.from(click("100-3").removed),["100-3"]);assert.deepEqual(keys(),["100-1"])
})

// The rewrite of the archive commits the removal: an image copy that cannot
// be deleted afterwards is reported on its own, and the panel drops the row.
test("opened reports a removed row although its image copy could not be deleted", t => {
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"notification-opened-cleanup-"))
 t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
 const p=pictureStore(temp),copy=p.picture("100-1"),shown=p.revisions().get("100-1")
 // A name the cleanup removes is a directory that is not empty, so unlink fails.
 const blocked=path.join(p.images,"100-1-image");fs.mkdirSync(blocked);fs.writeFileSync(path.join(blocked,"x"),"x")
 const result=helper.spawnSync(["opened","100-1",shown],{env:{...process.env,HOME:temp,NC_STORE:p.store},encoding:"utf8"})
 assert.equal(result.status,0,result.stdout+result.stderr)
 assert.deepEqual(JSON.parse(result.stdout),{ok:true,removed:true,cleaned:false})
 assert.deepEqual(p.revisions(),new Map());assert.equal(fs.existsSync(copy),false);assert.ok(fs.existsSync(blocked))
 const state=openedService()
 state.entries=[{key:"100-1"}];state.removeOpened("100-1",shown);state.finish(0,result.stdout)
 assert.deepEqual(Array.from(state.entries),[]);assert.deepEqual(state.released,["100-1"]);assert.equal(state.removalError,"")
 assert.ok(state.warnings.some(line=>line.includes("could not be deleted")),state.warnings.join("\n"))
})

// `opened` tombstones the key as `remove` does: a later sync does not bring
// back a newer notification under that key, so no second `remove` is needed.
test("a row that opened removed stays out after its source changes", t => {
 const f=fixture(t),stamp=Date.now(),key=`${stamp}-1`,file=path.join(f.source,"history",`${key}.json`)
 fs.writeFileSync(file,JSON.stringify({timestamp:stamp,app:"Chat",summary:"First"}))
 f.run("sync");assert.deepEqual(f.run("list").map(row=>row.key),[key])
 const call=args=>{ const r=helper.spawnSync(args,{env:f.env,encoding:"utf8"}); assert.equal(r.status,0,r.stderr); return JSON.parse(r.stdout) }
 // A row without a picture still has its revision, the one the panel shows.
 const revision=f.run("list")[0].revision;assert.match(revision,/^[0-9a-f]{64}$/)
 assert.equal(call(["picture",key,revision]).revision,revision)
 assert.deepEqual(call(["opened",key,revision]),{ok:true,removed:true,cleaned:true})
 assert.deepEqual(f.run("list"),[])
 fs.writeFileSync(file,JSON.stringify({timestamp:stamp,app:"Chat",summary:"Second"}))
 f.run("sync");assert.deepEqual(f.run("list"),[])
})

test('Omasnap screenshot vectors become a fixed intent and opener falls back in order',t=>{
 const f=fixture(t),stamp=Date.now(),file=path.join(f.temp,'shot with spaces.png')
 fs.writeFileSync(file,'fixture')
 for(const [i,argv] of [[0,['omasnap','file://'+file]],[1,['/usr/bin/omasnap',file]],[2,['/tmp/omasnap',file]],[3,['omasnap',file,'--extra']]]) {
  fs.writeFileSync(path.join(f.source,`${stamp}-${i}.json`),JSON.stringify({timestamp:stamp,app:'omarchy-action',summary:'Screenshot',body:'Edit',execArgv:JSON.stringify(argv)}))
 }
 f.run('sync');assert.equal(f.run('list').filter(row=>row.fileAction==='edit-screenshot').length,2)
 // An unchanged original whose preview was accepted goes to the editor.
 const p=pictureStore(f.temp)
 p.picture(`${stamp}-0`,{file,fileDigest:p.sha('fixture')})
 const shown=p.revisions().get(`${stamp}-0`)
 const bin=path.join(f.temp,'bin');fs.mkdirSync(bin)
 for(const name of ['sleep','setsid','jq']) fs.symlinkSync('/usr/bin/'+name,path.join(bin,name))
 for(const name of ['omasnap','tensaku-edit','xdg-open']) fs.writeFileSync(path.join(bin,name),'#!/bin/bash\nprintf "%s" "'+name+'" > "$MARKER"\n',{mode:0o755})
 fs.writeFileSync(path.join(bin,'file'),'#!/bin/bash\n/usr/bin/cat >/dev/null; echo image/png\n',{mode:0o755})
 fs.writeFileSync(path.join(bin,'magick'),'#!/bin/bash\nexec /usr/bin/cat\n',{mode:0o755})
 const marker=path.join(f.temp,'marker'),helper=path.join(require('./helper.cjs').picturePlugin(f.temp),'bin/open-notification-image')
 for(const name of ['omasnap','tensaku-edit','xdg-open']) {
  const r=spawnSync('/usr/bin/bash',[helper,'edit-screenshot',`${stamp}-0`,shown],{env:{...process.env,HOME:f.temp,PATH:bin,MARKER:marker,NC_STORE:p.store},encoding:'utf8'})
  assert.equal(r.status,0,r.stderr);assert.equal(fs.readFileSync(marker,'utf8'),name);fs.unlinkSync(path.join(bin,name))
 }
})

// One Service serves every monitor's panel. Each action carries the panel
// visit that started it: its success closes only that visit and its error
// shows only there, while the archive change it earned happens either way.
test("a delayed action result belongs to the visit that started it; the archive settles either way",()=>{
 const first={},second={}
 // A delayed default action Foamy runs: the success names the first visit.
 const asked=focusService()
 asked.focusNotification({key:"100-1",app:"Vivaldi",revision:SHOWN},true,"",first)
 assert.equal(asked.rowAction.phase,"asking");assert.equal(asked.rowAction.visit,first)
 asked.focusNotification({key:"100-2",app:"Vivaldi"},true,"",second)
 assert.equal(asked.rowAction.visit,first,"a click from another panel waits for the running action")
 asked.focusProc.running=false;asked.finishFocus(0,0,"invoked")
 assert.deepEqual(asked.completedVisits,[first]);assert.equal(asked.rowAction,null)
 // A delayed opener success: the opened row is removed and only the first visit closes.
 const opened=focusService();opened.foamyApproves=false
 opened.focusNotification({key:"100-1",app:"omarchy-action",preview:"file:///s/images/100-1-preview.png",fileAction:"view-image",revision:SHOWN},true,"",first)
 assert.equal(opened.rowAction.phase,"opening")
 opened.focusProc.running=false;opened.finishFocus(0,0,"original "+SHOWN)
 assert.deepEqual(opened.completedVisits,[first])
 assert.deepEqual(Array.from(opened.openedProc.command),["helper","opened","100-1",SHOWN],"the opened row is removed")
 // A failure names the visit whose panel shows it.
 const failed=focusService()
 failed.focusNotification({key:"100-1",app:"Vivaldi"},false,"",first)
 failed.focusProc.running=false;failed.finishFocus(1,0,"")
 assert.match(failed.focusError,/Could not focus the sending app/);assert.equal(failed.lastActionFeedback.visit,first)
 // A stale completion (the Foamy that was asked was replaced) closes nothing and says nothing.
 const stale=focusService()
 stale.focusNotification({key:"100-1",app:"Vivaldi"},true,"",first)
 stale.peerGeneration++
 stale.focusProc.running=false;stale.finishFocus(0,0,"invoked")
 assert.deepEqual(stale.completedVisits,[]);assert.equal(stale.focusError,"");assert.equal(stale.rowAction,null)
})
