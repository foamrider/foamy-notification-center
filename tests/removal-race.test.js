const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")
const test = require("node:test")
const Model = require("./qml-process.cjs").loadJs("Model.js")

// Exercise the service's actual handlers with delayed process output.
const source = fs.readFileSync(path.join(__dirname, "../Service.qml"), "utf8")
function service() {
  const context = vm.createContext({
    entries: [], removedKeys: {}, pageSize: 500, archiveRevision: 0,
    removeBatchSize: 200, removeQueueLimit: 20000,
    openedProc: {running: false, launched: false}, openedQueue: [], pendingRemovalKeys: [], activeRemovalKeys: [], removalError: "",
    removeErrors: { text: "" },
    watchProc: {launched: false, running: false, write() {}}, drainingRemovalBatches: [], drainingRemovalCount: 0,
    removeProc: { running: false, launched: false, command: [] },
    entriesReset() {}, entryAdded() {}, storeCommand(args) { return args }, storeUnavailable() { return false },
    Quickshell: { execDetached() {} },
    quietRemovalKeys: {}, helperRemovedKeys: {}, foamySource: true, peer: { call() {} },
    searchQuery: "", entriesQuery: "", listLimit: 500, hasMore: false, unreadSource: [], reloadArchive: { restart() {} }
  })
  context.root = context
  for (const name of ["remove", "removeMany", "startRemoval", "finishRemoval", "acknowledgeRemoved", "retireRemovalBatches", "finishClear", "absorb", "absorbUnread", "visibleEntries"]) {
    const start = source.indexOf(`  function ${name}(`)
    assert.notEqual(start, -1, name)
    const end = source.indexOf("\n  }", start) + 4
    vm.runInContext(source.slice(start, end), context)
  }
  return context
}

test("delayed watcher and list results cannot restore a removed unread entry", () => {
  const state = service()
  const clicked = { key: "300-1", timestamp: 300, urgency: 2 }
  const retained = { key: "200-2", timestamp: 200, urgency: 1 }
  state.absorb(JSON.stringify(retained))
  state.absorb(JSON.stringify(clicked))
  state.remove(clicked.key)
  state.absorb(JSON.stringify(clicked))
  state.entries = state.visibleEntries([clicked, retained])
  assert.deepEqual(Array.from(state.entries, entry => entry.key), [retained.key])
  assert.deepEqual(Model.unreadState(state.entries, 0), {
    unread: 1, hasCriticalUnread: false
  })
  state.remove(retained.key)
  state.absorb(JSON.stringify(retained))
  assert.equal(Model.unreadState(state.entries, 0).unread, 0)
})

test("stack dismissal batches captured keys and retains later arrivals", () => {
  const state = service()
  state.entries = [
    { key: "300-1", timestamp: 300, app: "Chat" },
    { key: "200-1", timestamp: 200, app: "Chat" },
    { key: "100-1", timestamp: 100, app: "Other" }
  ]
  state.removeMany(["300-1", "200-1", "300-1"])
  assert.deepEqual(Array.from(state.removeProc.command), ["remove", "300-1", "200-1"])
  state.absorb(JSON.stringify({ key: "400-1", timestamp: 400, app: "Chat" }))
  state.absorb(JSON.stringify({ key: "300-1", timestamp: 300, app: "Chat" }))
  assert.deepEqual(Array.from(state.entries, entry => entry.key), ["400-1", "100-1"])
  state.remove("100-1")
  assert.deepEqual(Array.from(state.pendingRemovalKeys), ["100-1"])
})

test("failed dismissal releases only failed tombstones and reloads for retry", () => {
  const state = service()
  const failed = { key: "300-1", timestamp: 300 }
  const removed = { key: "200-1", timestamp: 200 }
  state.entries = [failed, removed]
  state.watchProc = {launched: true, running: true, write() {}}
  state.removeProc = require("./qml-process.cjs").processFixture(source, "removeProc", state, {})
  state.releaseNotificationActions = () => {}
  let reloads = 0
  state.load = () => { reloads++; state.entries = state.visibleEntries([failed, removed]) }
  state.removeErrors = { text: "Read-only archive" }
  state.console = { warn() {} }
  state.remove(removed.key)
  state.remove(failed.key)
  state.removeProc.exit(0, 0)
  state.removeProc.exit(1, 0)
  assert.equal(reloads, 1)
  assert.match(state.removalError, /Try again/)
  assert.deepEqual(Array.from(state.entries, entry => entry.key), [failed.key])
  assert.equal(state.removedKeys[failed.key], undefined)
  assert.equal(state.removedKeys[removed.key], true)
  state.remove(failed.key)
  assert.deepEqual(Array.from(state.removeProc.command), ["remove", failed.key])
})

test("a failed first dismissal batch remains visible after the final batch succeeds", () => {
  const state = service()
  const keys = Array.from({length: 201}, (_, i) => `${i + 1}-1`)
  state.removeProc = require("./qml-process.cjs").processFixture(source, "removeProc", state, {})
  state.load = () => {}
  state.releaseNotificationActions = () => {}
  state.removeMany(keys)
  state.removeProc.exit(1, 0)
  assert.deepEqual(Array.from(state.removeProc.command), ["remove", keys[200]])
  assert.match(state.removalError, /Try again/)
  state.removeProc.exit(0, 0)
  assert.match(state.removalError, /Try again/)
  state.remove(keys[0])
  assert.equal(state.removalError, "", "a new dismissal starts with a fresh status")
})

test("completed dismissals drain in order during the same watcher session", () => {
  const state = service()
  let barriers = 0
  state.watchProc = { launched: true, running: true, write() { barriers++ } }
  state.releaseNotificationActions = () => {}
  state.removeProc = require("./qml-process.cjs").processFixture(source, "removeProc", state, {})
  const list = require("./qml-process.cjs").block(source, "listProc")
  const at = list.indexOf("onStreamFinished: {")
  const finishList = list.slice(list.indexOf("{", at), list.indexOf("\n      }", at) + 8)
  state.listQuery = ""
  state.differsFrom = () => true
  for (let i = 0; i < 500; i++) {
    const rows = [1, 2].map(id => ({key: `${i}-${id}`, timestamp: i}))
    for (const row of rows) state.absorb(JSON.stringify(row))
    state.listRevision = state.archiveRevision
    for (const row of rows) {
      state.remove(row.key)
      state.removeProc.exit(0, 0)
    }
    assert.equal(barriers, (i + 1) * 2, "each successful write requests a watcher acknowledgment")
    state.absorb(JSON.stringify(rows[0]))
    state.absorb('{"event":"removalsDrained"}')
    state.absorb(JSON.stringify(rows[1]))
    assert.equal(state.entries.length, 0, "an older watcher row from either batch stays hidden")
    state.absorb('{"event":"removalsDrained"}')
    assert.equal(Object.keys(state.removedKeys).length, 0, "the session no longer retains drained keys")
    state.text = JSON.stringify(rows)
    vm.runInContext("(function() " + finishList + ")()", state)
    assert.equal(state.entries.length, 0, "an older list stays invalid after both watcher acknowledgments")
    assert.equal(state.unreadSource.length, 0)
  }
})

test("a stalled watcher bounds retained keys and its exit releases capacity", () => {
  const {processFixture} = require("./qml-process.cjs")
  const state = service()
  state.removeQueueLimit = 2
  state.watchProc = processFixture(source, "watchProc", state, {launched:true, running:true, write() {}})
  state.removeProc = processFixture(source, "removeProc", state, {})
  state.releaseNotificationActions = () => {}
  state.scheduleWatchRestart = () => {}
  state.removeMany(["1-1", "1-2"])
  state.removeProc.exit(0, 0)
  assert.equal(state.removeMany(["1-3"]), false)
  state.watchProc.exit(1, 0)
  assert.equal(state.removeMany(["1-3"]), true)
  state.removeProc.exit(0, 0)
  assert.deepEqual(Object.keys(state.removedKeys), [], "a stopped watcher cannot replay the next dismissal")
})

test("callback cleanup runs only after durable dismissal and batches exact keys, one batch at a time", () => {
 const state=service(),calls=[]
 let answer=true
 state.releasePending=[];state.releaseInFlight=[];state.releaseLimit=50000;state.releaseRetry={running:false,restart(){this.running=true}}
 // Contract v2: Foamy is asked over its IPC (FoamyPeerIpc), never by deleting its files.
 state.peer.call=(target,method,args,done)=>{calls.push([target,method,...args]);done(answer,answer?'ok':'')}
 for(const name of ["releaseNotificationActions","pumpReleases"]) {
  const start=source.indexOf(`  function ${name}(`)
  vm.runInContext(source.slice(start,source.indexOf("\n  }",start)+4),state)
 }
 const keys=Array.from({length:1001},(_,i)=>`${i+1}-1`)
 state.releaseNotificationActions(keys)
 // All 11 batches go out (more than FoamyPeerIpc's 8 concurrent CLI calls), in order.
 assert.equal(calls.length,11)
 assert.equal(calls[0][2].split(',').length,100)
 assert.deepEqual(calls[10],["foamy.notifications","releaseHistory","1001-1"])
 // A failed batch stays queued for a retry instead of being dropped.
 answer=false;state.releaseNotificationActions(['5-5'])
 assert.equal(state.releasePending.length,1);assert.equal(state.releaseRetry.running,true)
 answer=true;state.releaseRetry.running=false;state.pumpReleases()
 assert.equal(state.releasePending.length,0)
 state.activeRemovalKeys=['100-1'];state.removeErrors={text:''};state.exitCode=0;state.exitStatus=0
 const handler=source.indexOf("    onExited: function (exitCode, exitStatus) {",source.indexOf("    id: removeProc"))
 const before=calls.length
 vm.runInContext(source.slice(source.indexOf("{",handler)+1,source.indexOf("\n    }",handler)),state)
 assert.equal(calls[before][2],"100-1")
 // Keys Foamy itself reported as handled are not sent back to it.
 state.quietRemovalKeys={'100-2':true};state.activeRemovalKeys=['100-2']
 vm.runInContext(source.slice(source.indexOf("{",handler)+1,source.indexOf("\n    }",handler)),state)
 assert.equal(calls.length,before+1)
 state.foamySource=false;state.releaseNotificationActions(['1-1']);assert.equal(calls.length,before+1)
})

test("a queued Clear all keeps its own click-time cutoff (requests at 1000 and 2000, first clear ends at 3000)", () => {
 const {processFixture}=require("./qml-process.cjs")
 const state=service(),started=[]
 let clock=1000
 state.Date={now:()=>clock}
 state.clearPendingCut="";state.unreadSource=[];state.foamySource=false;state.load=()=>{}
 state.clearProc=processFixture(source,"clearProc",state,{cut:""})
 Object.defineProperty(state.clearProc,"command",{
  get(){return this._cmd||[]},
  set(v){this._cmd=Array.from(v);started.push(this._cmd[1])}
 })
 const start=source.indexOf("  function clearAll(")
 vm.runInContext(source.slice(start,source.indexOf("\n  }",start)+4),state)
 state.clearAll()                       // click at 1000
 clock=2000;state.clearAll()            // click at 2000 while the first runs
 assert.deepEqual(started,["1000"]);assert.equal(state.clearPendingCut,"2000")
 clock=3000                             // the first clear exits at 3000
 state.clearProc.exit(0,0)
 assert.deepEqual(started,["1000","2000"],"the queued clear uses its click-time cutoff, not the exit time")
 assert.equal(state.clearPendingCut,"")
})

test("a failed Clear all says so and reloads, or runs the queued clear; a missing helper drops the queue", () => {
 const {processFixture}=require("./qml-process.cjs")
 const FoamyNative=require("../kit/node-loader.cjs").load("FoamyNative")
 const take=name=>{const start=source.indexOf(`  function ${name}(`);return source.slice(start,source.indexOf("\n  }",start)+4)}
 // The clear handler as Quickshell runs it on clearProc, with the real storeUnavailable.
 const finish=(code,pending,failStart=false)=>{
  const state=service(),released=[],starts=[]
  Object.assign(state,{FoamyNative,console:{warn(){}},helperUnavailable:false,loads:0,clearPendingCut:pending,
   load(){state.loads++},releaseBefore(cut){released.push(cut)}})
  vm.runInContext(take("storeUnavailable"),state)
  state.clearProc=processFixture(source,"clearProc",state,{cut:"1000",launched:true,running:true})
  Object.defineProperty(state.clearProc,"command",{
   get(){return this._cmd||[]},
   set(v){this._cmd=Array.from(v);starts.push(this._cmd[1])}
  })
  if(failStart) state.clearProc.failStart()
  else state.clearProc.exit(code,0)
  return {state,released,starts}
 }
 // Failed, nothing queued: the error shows, the list is read again, Foamy is not asked.
 let r=finish(1,"")
 assert.equal(r.state.removalError,"Could not clear notifications. Try again.")
 assert.equal(r.state.loads,1);assert.deepEqual(r.released,[]);assert.deepEqual(r.starts,[])
 // Failed start (running -> false without exited): settles with error and reloads, without marking helperUnavailable.
 r=finish(0,"",true)
 assert.equal(r.state.removalError,"Could not clear notifications. Try again.")
 assert.equal(r.state.helperUnavailable,false);assert.equal(r.state.loads,1)
 // Failed with a clear queued: that clear starts with its own cutoff.
 r=finish(1,"2000")
 assert.equal(r.state.removalError,"Could not clear notifications. Try again.")
 assert.deepEqual(r.starts,["2000"]);assert.equal(r.state.clearPendingCut,"");assert.equal(r.state.loads,0)
 // No helper for this CPU: its own text, and the queued clear is dropped.
 r=finish(127,"2000")
 assert.equal(r.state.removalError,FoamyNative.UNAVAILABLE_TEXT)
 assert.equal(r.state.clearPendingCut,"");assert.deepEqual(r.starts,[]);assert.equal(r.state.loads,0);assert.deepEqual(r.released,[])
 // A clear that worked is released to Foamy with its cutoff.
 r=finish(0,"");assert.deepEqual(r.released,["1000"]);assert.equal(r.state.removalError,"");assert.equal(r.state.loads,1)
})

test("single-key releases are compacted and the in-flight batch is never lost", () => {
 const state=service(),calls=[],answers=[]
 state.releasePending=[];state.releaseInFlight=[];state.releaseLimit=50000;state.releaseRetry={running:false,restart(){this.running=true}}
 // Foamy answers later: callbacks are held until released below.
 state.peer.call=(target,method,args,done)=>{calls.push(args[0].split(","));answers.push(done)}
 for(const name of ["releaseNotificationActions","pumpReleases"]) {
  const start=source.indexOf(`  function ${name}(`)
  vm.runInContext(source.slice(start,source.indexOf("\n  }",start)+4),state)
 }
 for(let i=1;i<=101;i++) state.releaseNotificationActions([`${i}-1`])
 assert.equal(calls.length,1);assert.deepEqual(calls[0],["1-1"])
 answers.shift()(true,"ok")
 // The other 100 single-key requests go out as one full batch, nothing skipped.
 assert.deepEqual(calls[1],Array.from({length:100},(_,i)=>`${i+2}-1`))
 answers.shift()(false,"")
 assert.equal(state.releasePending.length,100,"a failed batch stays pending")
 state.releaseRetry.running=false;state.pumpReleases();answers.shift()(true,"ok")
 assert.equal(state.releasePending.length,0)
})

test("the unread badge stays current while a search filters the list", () => {
 const state=service()
 state.searchQuery="needle";state.unreadSource=[{key:"1-1",timestamp:1}];state.entries=[]
 for(const name of ["absorbUnread"]) {
  const start=source.indexOf(`  function ${name}(`)
  vm.runInContext(source.slice(start,source.indexOf("\n  }",start)+4),state)
 }
 state.absorb(JSON.stringify({key:"2-2",timestamp:2,urgency:2,summary:"critical"}))
 assert.deepEqual(Array.from(state.unreadSource,r=>r.key),["2-2","1-1"])
 state.removeMany(["1-1"])
 assert.deepEqual(Array.from(state.unreadSource,r=>r.key),["2-2"])
})

test("a changed row of search results is read again from the store instead of replaced in place", () => {
 const state=service()
 let reloads=0
 state.reloadArchive={restart(){reloads++}}
 const hit={key:"1-1",timestamp:1,body:"needle"},changed={key:"1-1",timestamp:1,body:"complete"}
 // The rows answer the search "needle": only the store can say whether the changed row still matches it.
 state.searchQuery="needle";state.entriesQuery="needle";state.entries=[hit];state.unreadSource=[hit]
 state.absorb(JSON.stringify(changed))
 assert.deepEqual(Array.from(state.entries,r=>r.body),["needle"])
 assert.equal(reloads,1)
 assert.equal(state.archiveRevision,1,"a read already running is read again")
 assert.deepEqual(Array.from(state.unreadSource,r=>r.body),["complete"])
 // Without a search the row is replaced where it is, with no read.
 state.searchQuery="";state.entriesQuery=""
 state.absorb(JSON.stringify(changed))
 assert.deepEqual(Array.from(state.entries,r=>r.body),["complete"])
 assert.equal(reloads,1)
})

test("Clear all's release to Foamy is retried while Foamy answers busy", () => {
 const state=service(),calls=[]
 let answer="busy"
 state.releaseBeforeCut=0;state.releaseBeforeBusy=false;state.releaseRetry={running:false,restart(){this.running=true}}
 state.peer.call=(target,method,args,done)=>{calls.push(args[0]);done(true,answer)}
 for(const name of ["releaseBefore","pumpReleaseBefore"]) {
  const start=source.indexOf(`  function ${name}(`)
  vm.runInContext(source.slice(start,source.indexOf("\n  }",start)+4),state)
 }
 state.releaseBefore("1000")
 assert.deepEqual(calls,["1000"]);assert.equal(state.releaseRetry.running,true);assert.equal(state.releaseBeforeCut,1000)
 answer="ok";state.releaseRetry.running=false;state.releaseBefore("900")
 assert.deepEqual(calls,["1000","1000"],"the newest cutoff is kept");assert.equal(state.releaseBeforeCut,0)
})

test("a newer Clear all cutoff that arrives during an in-flight release is sent afterwards", () => {
 const state=service(),calls=[],answers=[]
 state.releaseBeforeCut=0;state.releaseBeforeBusy=false;state.releaseRetry={running:false,restart(){this.running=true}}
 state.peer.call=(target,method,args,done)=>{calls.push(args[0]);answers.push(done)}
 for(const name of ["releaseBefore","pumpReleaseBefore"]) {
  const start=source.indexOf(`  function ${name}(`)
  vm.runInContext(source.slice(start,source.indexOf("\n  }",start)+4),state)
 }
 state.releaseBefore("1000");state.releaseBefore("2000")
 assert.deepEqual(calls,["1000"])
 answers.shift()(true,"ok")
 assert.deepEqual(calls,["1000","2000"])
 answers.shift()(true,"ok")
 assert.equal(state.releaseBeforeCut,0)
})

test("removeProc chunks large key sets to avoid argv E2BIG and settles on failed starts", () => {
 const {processFixture}=require("./qml-process.cjs")
 const state=service(),batches=[],released=[]
 state.removeBatchSize=200
 state.console={warn(){}}
 state.load=()=>{state.reloads=(state.reloads||0)+1}
 state.releaseNotificationActions=keys=>released.push(...keys)
 const finishStart=source.indexOf("  function finishRemoval(")
 assert.notEqual(finishStart,-1,"missing finishRemoval")
 vm.runInContext(source.slice(finishStart,source.indexOf("\n  }",finishStart)+4),state)
 state.removeProc=processFixture(source,"removeProc",state,{removeErrors:{text:""}})
 Object.defineProperty(state.removeProc,"command",{
  get(){return this._cmd||[]},
  set(v){this._cmd=Array.from(v);batches.push(this._cmd)}
 })
 const keys=Array.from({length:450},(_,i)=>`${1000+i}-1`)
 state.removeMany(keys)
 assert.equal(batches.length,1)
 assert.equal(batches[0].length,201,"remove + 200 keys max per process launch")
 state.removeProc.exit(0,0)
 assert.equal(batches.length,2);assert.equal(batches[1].length,201)
 state.removeProc.exit(0,0)
 assert.equal(batches.length,3);assert.equal(batches[2].length,51)
 state.removeProc.exit(0,0)
 assert.equal(released.length,450);assert.equal(state.pendingRemovalKeys.length,0);assert.equal(state.activeRemovalKeys.length,0)
 // Failed start (running -> false without exited): rolls back tombstones, reports error and reloads.
 state.removeMany(["9000-1","9001-1"])
 state.removeProc.failStart()
 assert.equal(state.removedKeys["9000-1"],undefined);assert.equal(state.removedKeys["9001-1"],undefined)
 assert.equal(state.removalError,"Could not dismiss notifications. Try again.")
 assert.equal(state.reloads,1)
})

test("a removal batch that cannot fit can be retried intact", () => {
  const state = service()
  state.removeQueueLimit = 2
  state.remove("100-1")
  state.remove("200-1")
  state.entries = [{key:"300-1"}, {key:"400-1"}]
  assert.equal(state.removeMany(["200-1","300-1","400-1"], true), false)
  assert.deepEqual(Object.keys(state.removedKeys), ["100-1","200-1"])
  assert.deepEqual(Object.keys(state.quietRemovalKeys), [])
  assert.equal(state.entries.length, 2)
  assert.deepEqual(Array.from(state.pendingRemovalKeys), ["200-1"])
  assert.match(state.removalError, /Try again/)
  assert.equal(state.removeMany(["300-1","300-1"], true), true)
  assert.deepEqual(Array.from(state.pendingRemovalKeys), ["200-1","300-1"])
  assert.deepEqual(Object.keys(state.quietRemovalKeys), ["300-1"])
})
