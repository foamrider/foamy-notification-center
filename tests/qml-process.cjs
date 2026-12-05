// Runs a Process's own handlers from Service.qml in node, emitted the way
// Quickshell 0.3.2 emits them: a normal end is exited() and then running ->
// false (running is already false in onExited, and true again when the
// handler started the next step); a start that fails (missing binary) emits
// only running -> false.
//
//   const proc = processFixture(source, "dndProc", state, {dndOutput: {text: ""}})
//   state.dndProc = proc; state.toggleDnd(); proc.exit(0, 0); proc.failStart()
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")

function loadJs(name) {
  const file = path.resolve(__dirname, "..", name)
  let source = fs.readFileSync(file, "utf8")
  const deps = []
  source = source.replace(/^\s*\.pragma\s+library\s*$/gm, "").replace(/^\s*\.import\s+"([^"]+)"\s+as\s+(\w+)\s*$/gm, (_, dep, alias) => {
    deps.push([alias, loadJs(path.relative(path.resolve(__dirname, ".."), path.resolve(path.dirname(file), dep)))])
    return ""
  })
  const mod = { exports: {} }
  const fn = new Function("module", "exports", ...deps.map(d => d[0]), source)
  fn(mod, mod.exports, ...deps.map(d => d[1]))
  return mod.exports
}

function block(source, id) {
  const start = source.indexOf(`    id: ${id}\n`)
  if (start < 0) throw new Error(`no Process with id ${id}`)
  return source.slice(start, source.indexOf("\n  }", start))
}

// A handler's text: its first line, plus the indented lines of a multi-line body.
function handler(source, id, name) {
  const lines = block(source, id).split("\n")
  const head = `    ${name}: `
  const at = lines.findIndex(line => line.startsWith(head))
  if (at < 0) return ""
  const out = [lines[at].slice(head.length)]
  for (let i = at + 1; i < lines.length; i++) {
    if (lines[i].startsWith("      ")) { out.push(lines[i]); continue }
    if (lines[i] === "    }") out.push(lines[i])
    break
  }
  return out.join("\n")
}

function processFixture(source, id, root, props) {
  const proc = vm.createContext({running: false, launched: false, command: [], root, console, ...props})
  const exited = handler(source, id, "onExited")
  const changed = handler(source, id, "onRunningChanged")
  const runExited = (code, status) => {
    if (!exited) return
    if (exited.startsWith("function")) vm.runInContext(`(${exited})(${code}, ${status})`, proc)
    else vm.runInContext(`(function() { ${exited} })()`, proc)
  }
  const runChanged = () => { if (changed) vm.runInContext(changed, proc) }
  proc.starts = 0
  // A command set and started counts as one start (the fixture's `running` is a plain value).
  proc.exit = (code, status) => { proc.running = false; runExited(code, status); runChanged() }
  proc.failStart = () => { proc.running = false; runChanged() }
  return proc
}

// A `readonly property TYPE NAME: EXPRESSION` binding from `source`, read
// live on `state` as QML re-evaluates it.
function readonlyBinding(source, name, state) {
  const line = new RegExp(`^  readonly property \\w+ ${name}: (.+)$`, "m").exec(source)
  if (!line) throw new Error(`no readonly binding ${name}`)
  Object.defineProperty(state, name, {get: () => vm.runInContext(line[1], state)})
}

// Service.qml's click flow (focusNotification through finishFocus) on a
// plain focusProc: the test sets `running` to false and calls finishFocus.
function focusService() {
  const source = fs.readFileSync(path.resolve(__dirname, "../Service.qml"), "utf8")
  // foamyApproves: the source is a Foamy that runs commands only after its own approval prompt.
  const state = vm.createContext({foamyApproves: true, peerGeneration: 0, focusProc: {running: false}, rowAction: null, lastActionFeedback: null,
    Model: loadJs("Model.js"), pluginDir: "/plugin", omarchyPath: "/omarchy", removed: [], completed: 0, completedVisits: [], console,
    remove(key) { state.removed.push(key) }, focusCompleted(visit) { state.completed++; state.completedVisits.push(visit) }, actionApprovalPending(visit) { state.hintVisit = visit },
    // The removal after the opener: `opened` runs on openedProc, and a
    // confirmed removal is recorded in `removed` too.
    loads: 0, load() { state.loads++ }, activeRemovalKeys: [], pendingRemovalKeys: [], openedQueue: [], openedProc: {running: false, key: ""}, helperUnavailable: false, removalError: "",
    FoamyNative: loadJs("kit/FoamyNative.js"), storeUnavailable() { return false }, removedByHelper(key) { state.removed.push(key) },
    storeCommand(args) { return ["helper"].concat(args) }})
  state.root = state
  readonlyBinding(source, "pressingAction", state)
  readonlyBinding(source, "focusError", state)
  for (const name of ["startRowAction", "advanceRowAction", "actionFailed", "pressAction", "finishLiveAction", "runFocusCommand", "focusNotification", "focusWithoutAction", "focusSendingApp", "finishFocus",
    "removeOpened", "startOpened", "finishOpened"]) {
    const start = source.indexOf(`  function ${name}(`)
    vm.runInContext(source.slice(start, source.indexOf("\n  }", start) + 4), state)
  }
  return state
}

module.exports = {block, focusService, handler, loadJs, processFixture, readonlyBinding}
