const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const vm = require("node:vm")
const test = require("node:test")
const Model = require("./qml-process.cjs").loadJs("Model.js")
const helper = require("./helper.cjs")

const panel = fs.readFileSync(path.join(__dirname, "../Panel.qml"), "utf8")
const start = panel.indexOf("  function activate(")
const activate = panel.slice(start, panel.indexOf("\n  }", start) + 4)

function view(mode = "Auto") {
  const state = vm.createContext({
    clickAction: mode, Model, store: { focusNotification(row, useDefault) { state.delegated.push([row, useDefault]) } }, omarchyPath: "/omarchy",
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
  return { temp, source, archive: path.join(store, "archive.jsonl"), run(command) {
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

test("only absolute raster paths can reach the fixed opener; click settings still override it", () => {
  for (const file of [undefined, null, {}, [], "", "relative.png", "-option.png", "https://example.test/a.png",
    "file:///tmp/a.png", "/tmp/a.desktop", "/tmp/a.png.desktop", "/tmp/a.svg", "/tmp/a.png\n", "/tmp/a\u0000.png",
    '/tmp/a".png', "/tmp/a'.png"]) {
    assert.equal(Model.isPreviewFile(file), false)
  }
  for (const file of ["/tmp/preview.png", "/tmp/spaced image.JPG", "/tmp/a.gif", "/tmp/a.webp", "/tmp/a;literal.png"]) {
    const row = { key: "100-1", app: "Browser", file, execArgv: '["bash", "-c", "command"]' }
    assert.deepEqual(Model.fileCommand(row), ["xdg-open", file])
  }
  // "Auto" lets the service try the sender's default action first; "Focus the
  // app" asks for the app window only; "Nothing" does nothing.
  const row = { key: "100-1", app: "Browser", file: "/tmp/preview.png", execArgv: '["bash", "-c", "command"]' }
  for (const [mode, expected] of [["Auto", [[row, true]]], ["Focus the app", [[row, false]]], ["Nothing", []]]) {
    const state = view(mode)
    state.activate(row)
    assert.deepEqual(state.delegated, expected, mode)
    assert.equal(state.actions.length + state.images.length + state.removed.length, 0, mode)
    assert.equal(state.closed, 0, mode)
  }
})

const serviceSource = fs.readFileSync(path.join(__dirname, "../Service.qml"), "utf8")
function focusService() {
 const state=vm.createContext({focusProc:{running:false},focusEntry:null,focusError:"",invokingDefault:false,openingFile:false,Model,
  pluginDir:"/plugin",omarchyPath:"/omarchy",removed:[],completed:0,console,
  remove(key){state.removed.push(key)},focusCompleted(){state.completed++}})
 state.root=state
 for(const name of ["runFocusCommand","focusNotification","focusSendingApp","finishFocus"]) {
  const start=serviceSource.indexOf(`  function ${name}(`)
  vm.runInContext(serviceSource.slice(start,serviceSource.indexOf("\n  }",start)+4),state)
 }
 return state
}
test("live actions skip focus; missing, stock and older daemons use stock focus",()=>{
 for(const output of ["unavailable","Target not found.","Function not found.",""]) {
  const state=focusService();state.focusNotification({key:"100-1",app:"Vivaldi"})
  assert.deepEqual(Array.from(state.focusProc.command),["timeout","--kill-after=1s","5s","omarchy-shell","foamy.notifications","invokeDefault","100-1"])
  state.focusProc.running=false;state.finishFocus(0,0,output)
  assert.deepEqual(Array.from(state.focusProc.command),["timeout","--kill-after=1s","5s","bash","/plugin/bin/focus-notification-app","/omarchy","Vivaldi"])
  assert.equal(state.removed.length,0)
  state.focusProc.running=false;state.finishFocus(0,0,"")
  assert.deepEqual(Array.from(state.removed),["100-1"]);assert.equal(state.completed,1)
 }
 const state=focusService();state.focusNotification({key:"100-1",app:"Vivaldi"})
 state.focusProc.running=false;state.finishFocus(0,0,"invoked")
 assert.equal(state.invokingDefault,true);assert.equal(state.removed.length,0);assert.equal(state.completed,1)
})
test("focus failure and busy action retain history; focus-only skips the callback",()=>{
 const state=focusService();state.focusNotification({key:"100-1",app:"Vivaldi"},false)
 assert.equal(state.invokingDefault,false)
 state.focusProc.running=false;state.finishFocus(1,0,"")
 assert.equal(state.removed.length,0);assert.ok(state.focusError)
 state.focusNotification({key:"100-1",app:"Vivaldi"})
 state.focusProc.running=false;state.finishFocus(0,0,"busy")
 assert.equal(state.removed.length,0);assert.equal(state.focusEntry,null);assert.ok(state.focusError)
})
test("invalid app identity cannot become a stock focus regex",()=>{
 const state=focusService();state.focusNotification({key:"100-1",app:".*"},false)
 assert.equal(state.focusProc.running,false);assert.ok(state.focusError)
 state.focusNotification({key:"100-1",app:"org.example.App"},false)
 assert.equal(state.focusProc.command[6],"org\\.example\\.App")
})

test("a focus command that can't start runs the next fallback, then reports the error",()=>{
 const {processFixture}=require("./qml-process.cjs")
 const state=focusService()
 state.focusProc=processFixture(serviceSource,"focusProc",state,{focusOutput:{text:""}})
 state.focusNotification({key:"100-1",app:"Vivaldi"})
 assert.deepEqual(Array.from(state.focusProc.command),["timeout","--kill-after=1s","5s","omarchy-shell","foamy.notifications","invokeDefault","100-1"])
 // No timeout / omarchy-shell: no exited(), only running -> false. The stock focus fallback runs.
 state.focusProc.failStart()
 assert.deepEqual(Array.from(state.focusProc.command),["timeout","--kill-after=1s","5s","bash","/plugin/bin/focus-notification-app","/omarchy","Vivaldi"])
 assert.equal(state.focusProc.launched,true);assert.equal(state.focusError,"")
 // The fallback can't start either: the click says so instead of doing nothing.
 state.focusProc.failStart()
 assert.match(state.focusError,/Could not focus the sending app/);assert.equal(state.focusEntry,null)
 assert.equal(state.removed.length,0);assert.equal(state.completed,0)
 // A normal end (exited, then running -> false) finishes once.
 state.focusNotification({key:"100-1",app:"Vivaldi"},false)
 state.focusProc.exit(0,0)
 assert.deepEqual(Array.from(state.removed),["100-1"]);assert.equal(state.completed,1);assert.equal(state.focusProc.launched,false)
})
 test("no window silently retains history and clears stale focus feedback",()=>{
 const state=focusService();state.focusError="old error"
 state.focusNotification({key:"100-1",app:"Background"},false)
 state.focusProc.running=false;state.finishFocus(3,0,"")
 assert.equal(state.focusError,"");assert.equal(state.focusEntry,null)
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
 assert.match(state.focusError,/Could not focus the sending app/);assert.equal(state.focusEntry,null)
 })


test("live image actions win; expired screenshots use the screenshot editor and other pictures use the viewer", () => {
 for (const [fileAction, program] of [["edit-screenshot", "omasnap"], ["", "xdg-open"], ["arbitrary command", "xdg-open"]]) {
  const row = {key:"100-1",app:"omarchy-action",file:"/tmp/image with spaces.png",fileAction,execArgv:'["unsafe"]'}
  const live = focusService(); live.focusNotification(row)
  live.focusProc.running=false; live.finishFocus(0,0,"invoked")
  assert.equal(live.completed,1); assert.equal(live.removed.length,0)
  const expired = focusService(); expired.focusNotification(row)
  expired.focusProc.running=false; expired.finishFocus(0,0,"unavailable")
  assert.deepEqual(Array.from(expired.focusProc.command),["timeout","--kill-after=1s","5s","bash","/plugin/bin/open-notification-image",program==="omasnap"?"edit-screenshot":"view-image",row.file])
  assert.equal(expired.removed.length,0)
  expired.focusProc.running=false; expired.finishFocus(0,0,"")
  assert.deepEqual(Array.from(expired.removed),[row.key]); assert.equal(expired.completed,1)
 }
})
test("failed image open retains history for retry, including exit code 3", () => {
 for(const code of [1,3,127]) {
  const state=focusService(); state.focusNotification({key:"100-1",app:"omarchy-action",file:"/tmp/a.png",fileAction:"edit-screenshot"})
  state.focusProc.running=false; state.finishFocus(1,0,"")
  assert.deepEqual(Array.from(state.focusProc.command),["timeout","--kill-after=1s","5s","bash","/plugin/bin/open-notification-image","edit-screenshot","/tmp/a.png"])
  state.focusProc.running=false; state.finishFocus(code,0,"")
  assert.equal(state.removed.length,0); assert.equal(state.completed,0); assert.match(state.focusError,/Could not open the image/)
 }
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
 assert.equal(rows[0].fileAction,"edit-screenshot"); assert.deepEqual(Model.fileCommand(rows[0]),["omasnap",file])
})

test("fixed image launcher preserves spaces, rejects unsafe paths and reports startup failures without waiting for the editor", async t => {
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),"notification-image-open-"))
 t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
 const file=path.join(temp,"a picture.png"),marker=path.join(temp,"opened")
 fs.writeFileSync(file,"fixture")
 // Only these stubs and the launcher's own tools are on PATH, so an installed
 // omasnap, tensaku-edit or xdg-open is never chosen (or started).
 const bin=path.join(temp,"bin");fs.mkdirSync(bin)
 for(const name of ["jq","sleep","setsid"]) fs.symlinkSync("/usr/bin/"+name,path.join(bin,name))
 for(const program of ["omasnap","xdg-open"]) fs.writeFileSync(path.join(bin,program),'#!/bin/bash\nprintf "%s" "$1" > "$MARKER"\nexit "${OPEN_CODE:-0}"\n',{mode:0o755})
 const helper=path.join(__dirname,"../bin/open-notification-image")
 const run=(intent,image,extra={})=>spawnSync("/usr/bin/bash",[helper,intent,image],{env:{...process.env,PATH:bin,MARKER:marker,...extra},encoding:"utf8",timeout:2000})
 for(const intent of ["edit-screenshot","view-image"]) {
  assert.equal(run(intent,file).status,0);assert.equal(fs.readFileSync(marker,"utf8"),file)
  assert.equal(run(intent,file,{OPEN_CODE:"3"}).status,3)
 }
 for(const invalid of ["-option.png","/tmp/a.png\n","/tmp/a.desktop","/tmp/a.svg","https://example.test/a.png"]) assert.equal(run("edit-screenshot",invalid).status,2)
 assert.equal(run("edit-screenshot",path.join(temp,"missing.png")).status,4)
 assert.equal(run("arbitrary-command",file).status,2)
 const unavailable=path.join(temp,"unavailable");fs.mkdirSync(unavailable)
 fs.symlinkSync("/usr/bin/jq",path.join(unavailable,"jq"))
 assert.equal(run("edit-screenshot",file,{PATH:unavailable}).status,127)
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
  const result=spawnSync("/usr/bin/bash",[helper,"edit-screenshot",file],{env:{...process.env,PATH:bin,PIDFILE:pidFile},encoding:"utf8",timeout:5000,detached:true})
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

test('Omasnap screenshot vectors become a fixed intent and opener falls back in order',t=>{
 const f=fixture(t),stamp=Date.now(),file=path.join(f.temp,'shot with spaces.png')
 fs.writeFileSync(file,'fixture')
 for(const [i,argv] of [[0,['omasnap','file://'+file]],[1,['/usr/bin/omasnap',file]],[2,['/tmp/omasnap',file]],[3,['omasnap',file,'--extra']]]) {
  fs.writeFileSync(path.join(f.source,`${stamp}-${i}.json`),JSON.stringify({timestamp:stamp,app:'omarchy-action',summary:'Screenshot',body:'Edit',execArgv:JSON.stringify(argv)}))
 }
 f.run('sync');assert.equal(f.run('list').filter(row=>row.fileAction==='edit-screenshot').length,2)
 const bin=path.join(f.temp,'bin');fs.mkdirSync(bin)
 for(const name of ['jq','sleep','setsid']) fs.symlinkSync('/usr/bin/'+name,path.join(bin,name))
 for(const name of ['omasnap','tensaku-edit','xdg-open']) fs.writeFileSync(path.join(bin,name),'#!/bin/bash\nprintf "%s" "'+name+'" > "$MARKER"\n',{mode:0o755})
 const marker=path.join(f.temp,'marker'),helper=path.join(__dirname,'../bin/open-notification-image')
 for(const name of ['omasnap','tensaku-edit','xdg-open']) {
  const r=spawnSync('/usr/bin/bash',[helper,'edit-screenshot',file],{env:{...process.env,PATH:bin,MARKER:marker},encoding:'utf8'})
  assert.equal(r.status,0,r.stderr);assert.equal(fs.readFileSync(marker,'utf8'),name);fs.unlinkSync(path.join(bin,name))
 }
})
