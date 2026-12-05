// Buttons Foamy Notifications can still press: only labels cross into the
// center, which never stores or runs a sender's command (marketplace #9099).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const test = require('node:test')
const { loadJs, readonlyBinding } = require('./qml-process.cjs')
const Model = loadJs('Model.js')
const source = fs.readFileSync(path.join(__dirname, '../Service.qml'), 'utf8')
const plain = value => JSON.parse(JSON.stringify(value))

// With `held`, peer callbacks are kept there for the test to answer later.
function service(answers, held) {
  const calls = [], events = []
  const state = vm.createContext({
    Model, sourceKind: 'foamy', foamyApproves: true, peerGeneration: 0, liveActions: {}, liveActionsLoading: false, liveActionsAgain: false,
    approvedCommands: { state: 'loading', commands: [] }, approvalsError: '', approvalsLoading: false, approvalsAgain: false,
    rowAction: null, lastActionFeedback: null, focusProc: { running: false },
    focusCompleted(visit) { events.push(visit === undefined || visit === null ? 'completed' : { completed: visit }) }, actionApprovalPending(visit) { events.push(visit) },
    peer: { call(target, method, args, done) { calls.push([target, method, Array.from(args)]); if (held) held.push(done); else done(true, answers[method]) } }
  })
  state.root = state
  readonlyBinding(source, 'pressingAction', state)
  readonlyBinding(source, 'focusError', state)
  for (const name of ['startRowAction', 'actionFailed', 'refreshLiveActions', 'pressAction', 'finishLiveAction', 'refreshApprovedCommands', 'removeApprovedCommand', 'distrustPeer']) {
    const start = source.indexOf(`  function ${name}(`)
    vm.runInContext(source.slice(start, source.indexOf('\n  }', start) + 4), state)
  }
  return { state, calls, events }
}

test('Foamy\'s reply is validated: exact keys, a few plain labels', () => {
  assert.deepEqual(plain(Model.parseLiveActions('{"10-1":["View in Zendesk","Mark as read"]}')), { '10-1': ['View in Zendesk', 'Mark as read'] })
  for (const bad of ['', 'nope', '[]', '{"../x":["a"]}', '{"10-1":[]}', '{"10-1":[1]}', '{"10-1":[" "]}', '{"10-1":"a"}',
    JSON.stringify({ '10-1': Array(13).fill('a') })]) assert.deepEqual(plain(Model.parseLiveActions(bad)), {}, bad)
  assert.equal(Model.parseLiveActions(JSON.stringify({ '10-1': ['x'.repeat(200)] }))['10-1'][0].length, 80)
  // A huge reply is cut to 400 notifications.
  const many = Object.fromEntries(Array.from({ length: 401 }, (_, i) => [`${i + 1}-1`, ['View']]))
  assert.equal(Object.keys(Model.parseLiveActions(JSON.stringify(many))).length, 400)
})

test('labels are read from Foamy, never from the archive', () => {
  const { state, calls } = service({ centerActions: '{"10-1":["Mark as read"]}' })
  state.refreshLiveActions()
  assert.deepEqual(calls, [['foamy.notifications', 'centerActions', []]])
  assert.deepEqual(plain(state.liveActions), { '10-1': ['Mark as read'] })
  state.foamyApproves = false; state.refreshLiveActions()
  assert.deepEqual(plain(state.liveActions), {}); assert.equal(calls.length, 1)
})

test('a button press is delegated to Foamy by key and index', () => {
  const { state, calls, events } = service({ centerActions: '{"10-1":["View","Mark as read"]}', invokeCenterActionWithApproval: 'invoked' })
  state.refreshLiveActions()
  state.pressAction({ key: '10-1' }, 2); state.pressAction({ key: '../x' }, 0); state.pressAction({ key: '11-1' }, 0)
  assert.equal(calls.length, 1, 'only listed buttons are pressed')
  state.pressAction({ key: '10-1' }, 1)
  assert.deepEqual(calls[1], ['foamy.notifications', 'invokeCenterActionWithApproval', ['10-1', '1']])
  assert.deepEqual(events, ['completed']); assert.equal(state.focusError, '')
})

test('an action that expired meanwhile says so and refreshes the buttons', () => {
  const { state, calls, events } = service({ centerActions: '{"10-1":["Mark as read"]}', invokeCenterActionWithApproval: 'unavailable' })
  state.refreshLiveActions()
  state.pressAction({ key: '10-1' }, 0)
  assert.equal(state.focusError, 'This action is no longer available.')
  assert.deepEqual(events, []); assert.equal(calls.at(-1)[1], 'centerActions')
})

test('one press and one refresh run at a time; a busy press says so and refreshes', () => {
  const held = []
  const { state, calls } = service({}, held)
  const count = method => calls.filter(call => call[1] === method).length
  // Refreshes asked for while one runs become exactly one more refresh.
  state.refreshLiveActions(); state.refreshLiveActions(); state.refreshLiveActions(); state.refreshLiveActions()
  assert.equal(count('centerActions'), 1)
  held.shift()(true, '{"10-1":["View"]}')
  assert.equal(count('centerActions'), 2)
  held.shift()(true, '{"10-1":["View"]}')
  assert.equal(count('centerActions'), 2)
  // A second press before Foamy answers, or a press while a focus runs, does nothing.
  state.rowAction = { phase: 'asking', visit: null }
  state.pressAction({ key: '10-1' }, 0)
  assert.equal(count('invokeCenterActionWithApproval'), 0)
  state.rowAction = null
  state.pressAction({ key: '10-1' }, 0); state.pressAction({ key: '10-1' }, 0)
  assert.equal(count('invokeCenterActionWithApproval'), 1)
  held.shift()(true, 'busy')
  assert.equal(state.focusError, 'This notification is already being opened. Try again.')
  assert.equal(count('centerActions'), 3)
  // Once Foamy answered, the next press goes through.
  held.shift()(true, '{"10-1":["View"]}')
  state.pressAction({ key: '10-1' }, 0)
  assert.equal(count('invokeCenterActionWithApproval'), 2)
})

// A Foamy runs a sender's command only after the user approved it in its own
// prompt (storeInfo.commandApproval). Without that, the center asks it to run
// nothing: no buttons, no presses.
test('a Foamy that does not state its approval gate gets no button presses', () => {
  const { state, calls } = service({ centerActions: '{"10-1":["Mark as read"]}', invokeCenterActionWithApproval: 'invoked' })
  state.foamyApproves = false
  state.liveActions = { '10-1': ['Mark as read'] }
  state.refreshLiveActions(); state.pressAction({ key: '10-1' }, 0)
  assert.deepEqual(calls, []); assert.deepEqual(plain(state.liveActions), {})
})

test('a press Foamy is checking leaves the panel open', () => {
  const { state, calls, events } = service({ centerActions: '{"10-1":["Mark as read"]}', invokeCenterActionWithApproval: 'checking' })
  state.refreshLiveActions()
  const visit = {}
  state.pressAction({ key: '10-1' }, 0, visit)
  assert.deepEqual(events, [visit]); assert.equal(state.focusError, ''); assert.equal(state.pressingAction, false)
  assert.equal(calls.at(-1)[1], 'invokeCenterActionWithApproval')
})

// Foamy replaced while a press waits: the new Foamy may take a press at once,
// and the old answer neither ends that press nor says anything.
test('a press waiting on a replaced Foamy lets the next press go and its answer counts for nothing', () => {
  const held = []
  const { state, calls, events } = service({}, held)
  const presses = () => calls.filter(call => call[1] === 'invokeCenterActionWithApproval').length
  state.refreshLiveActions(); held.shift()(true, '{"10-1":["View"]}')
  state.pressAction({ key: '10-1' }, 0)
  const stale = held.shift()
  state.distrustPeer()
  assert.equal(state.pressingAction, false)
  state.refreshLiveActions(); held.shift()(true, '{"10-1":["View"]}')
  state.pressAction({ key: '10-1' }, 0)
  assert.equal(presses(), 2); assert.equal(state.pressingAction, true)
  stale(true, 'invoked')
  assert.equal(state.pressingAction, true, 'the old answer does not end the new press')
  assert.deepEqual(events, []); assert.equal(state.focusError, '')
  state.pressAction({ key: '10-1' }, 0)
  assert.equal(presses(), 2, 'one press at a time')
  held.shift()(true, 'invoked')
  assert.deepEqual(events, ['completed']); assert.equal(state.pressingAction, false)
})

test('a press Foamy holds for approval shows why and changes nothing', () => {
  const { state, calls, events } = service({ centerActions: '{"10-1":["Mark as read"]}', invokeCenterActionWithApproval: 'approval' })
  state.refreshLiveActions()
  const visit = {}
  state.pressAction({ key: '10-1' }, 0, visit)
  assert.equal(state.focusError, '')
  assert.deepEqual(events, [visit]); assert.equal(state.pressingAction, false)
  assert.deepEqual(plain(state.liveActions), { '10-1': ['Mark as read'] })
  assert.equal(calls.at(-1)[1], 'invokeCenterActionWithApproval', 'the buttons are not re-read')
})

test('the always-allowed commands are read from Foamy and removed by their argv only', () => {
  const display = '\u200e"omarchy-shell"\n\u200e"show"'
  const reply = JSON.stringify({ state: 'ready', error: '', limit: 100, commands: [{ argv: ['omarchy-shell', 'show'], display, builtIn: false }] })
  const { state, calls } = service({ approvedCommands: reply, removeApprovedCommand: 'ok' })
  state.refreshApprovedCommands()
  assert.deepEqual(plain(state.approvedCommands), { state: 'ready', error: '', commands: [{ argv: ['omarchy-shell', 'show'], display, builtIn: false }] })
  state.removeApprovedCommand(['omarchy-shell', 'show'])
  // An object, never a bare array: `qs ipc call` would split [a,b] into two arguments.
  assert.deepEqual(calls.slice(1), [['foamy.notifications', 'removeApprovedCommand', ['{"argv":["omarchy-shell","show"]}']],
    ['foamy.notifications', 'approvedCommands', []]])
  assert.equal(state.approvalsError, '')
  // Nothing is asked of a Foamy without the approval gate.
  state.foamyApproves = false; state.removeApprovedCommand(['omarchy-shell', 'show']); state.refreshApprovedCommands()
  assert.equal(calls.length, 3); assert.equal(state.approvedCommands.state, 'loading')
})

test('a removal Foamy did not make says so; a list this center could not read is "failed", not Foamy\'s "unreadable"', () => {
  for (const [answer, error] of [['busy', true], ['unavailable', true], ['missing', false], ['pending', false]]) {
    const { state } = service({ approvedCommands: '{"state":"unreadable","commands":[]}', removeApprovedCommand: answer })
    state.removeApprovedCommand(['p'])
    assert.equal(state.approvalsError !== '', error, answer)
    assert.equal(state.approvedCommands.state, 'unreadable')
  }
  const held = []
  const { state } = service({}, held)
  state.refreshApprovedCommands(); held.shift()(false, '')
  assert.deepEqual(plain(state.approvedCommands), { state: 'failed', commands: [] })
})

test('Foamy\'s approved-command reply is validated before it is shown', () => {
  const entry = { argv: ['omarchy-shell', 'show'], display: '"omarchy-shell"', builtIn: false }
  assert.deepEqual(plain(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: [entry] }))), { state: 'ready', error: '', commands: [entry] })
  for (const bad of ['', 'nope', '[]', '{"commands":[]}', '{"state":"odd","commands":[]}', '{"state":"ready","commands":{}}'])
    assert.deepEqual(plain(Model.parseApprovedCommands(bad)), { state: 'failed', error: '', commands: [] }, bad)
  // Foamy's own message comes along, bounded.
  const said = Model.parseApprovedCommands(JSON.stringify({ state: 'unreadable', error: 'Cannot read the list' + 'x'.repeat(400), commands: [] }))
  assert.equal(said.state, 'unreadable'); assert.equal(said.error.length, 300); assert.ok(said.error.startsWith('Cannot read the list'))
})

test('no approved command is left out without a word', () => {
  const entry = { argv: ['omarchy-shell', 'show'], display: '"omarchy-shell"', builtIn: false }
  // An entry the page cannot show as an argv with its display, or one that
  // breaks the helper's argv rules (an empty program, a program that starts
  // with "-", a NUL): the list is reported as failed, never shown without it.
  for (const odd of [{ argv: [], display: 'x' }, { argv: ['p', 1], display: 'x' }, { argv: ['p'], display: '' },
    { argv: Array(33).fill('p'), display: 'x' }, { argv: 'p', display: 'x' }, null,
    { argv: [''], display: 'x' }, { argv: ['', 'show'], display: 'x' }, { argv: ['-p'], display: 'x' },
    { argv: ['--help', 'p'], display: 'x' }, { argv: ['p', 'a\u0000b'], display: 'x' }, { argv: ['p\u0000'], display: 'x' }].map(odd => odd && { builtIn: false, ...odd }))
    assert.deepEqual(plain(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', error: '', commands: [odd, entry] }))),
      { state: 'failed', error: '', commands: [] }, JSON.stringify(odd))
  // A dash after the program is an argument like any other.
  assert.equal(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: [{ argv: ['p', '-x'], display: 'x', builtIn: false }] })).state, 'ready')
  const many = Array.from({ length: 101 }, (_, i) => ({ argv: ['p' + i], display: 'p' + i, builtIn: false }))
  assert.equal(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: many })).state, 'failed')
  // A long display is shortened with "…"; its argv, which removes it, stays whole.
  const long = { argv: ['p', 'x'.repeat(4000), 'y'.repeat(4000)], display: '"p"\n"' + 'x'.repeat(4000) + '"\n"' + 'y'.repeat(4000) + '"', builtIn: false }
  const shown = Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: [long, entry] }))
  assert.equal(shown.state, 'ready'); assert.equal(shown.commands.length, 2)
  assert.deepEqual(plain(shown.commands[0].argv), long.argv)
  assert.equal(shown.commands[0].display.length, 4097); assert.ok(shown.commands[0].display.endsWith('\u2026'))
  // A surrogate pair at the cut is kept whole or left out, never split.
  const astral = { argv: ['p'], display: 'a'.repeat(4095) + '\u{1F600}', builtIn: false }
  assert.equal(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: [astral] })).commands[0].display, 'a'.repeat(4095) + '\u2026')
})

test('Foamy\'s built-in commands are listed as built in, bounded apart from the user\'s', () => {
  const user = { argv: ['p'], display: '"p"', builtIn: false }
  const preset = { argv: ['omarchy-menu-keybindings'], display: '"omarchy-menu-keybindings"', builtIn: true }
  assert.deepEqual(plain(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: [preset, user] }))),
    { state: 'ready', error: '', commands: [preset, user] })
  // Every entry says which it is; anything but a boolean is a reply the page cannot read.
  for (const odd of [{ argv: ['p'], display: 'x' }, { argv: ['p'], display: 'x', builtIn: 'true' }, { argv: ['p'], display: 'x', builtIn: 1 }])
    assert.equal(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: [preset, odd] })).state, 'failed', JSON.stringify(odd))
  // 100 of the user's and the built-in ones fit; one more of either does not.
  const users = n => Array.from({ length: n }, (_, i) => ({ argv: ['p' + i], display: 'p' + i, builtIn: false }))
  const presets = n => Array.from({ length: n }, (_, i) => ({ argv: ['b' + i], display: 'b' + i, builtIn: true }))
  assert.equal(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: [...presets(16), ...users(100)] })).state, 'ready')
  assert.equal(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: [...presets(16), ...users(101)] })).state, 'failed')
  assert.equal(Model.parseApprovedCommands(JSON.stringify({ state: 'ready', commands: [...presets(17), ...users(1)] })).state, 'failed')
})

// The approval gate is what the current Foamy says, never a cached answer:
// a Foamy that is changing, not ready or older gets no clicks or presses.
function sourceService(storeInfo, held) {
  const f = service({ centerActions: '{"10-1":["Mark as read"]}', approvedCommands: '{"state":"ready","commands":[]}', invokeCenterActionWithApproval: 'invoked', storeInfo }, held)
  const { state } = f
  Object.assign(state, { peerApproves: true, sourceInfo: {}, retries: 0, used: [], sourceRetry: { restart() { state.retries++ } },
    useSource(kind, info) { state.used.push(kind); state.sourceKind = kind; state.sourceInfo = info } })
  Object.defineProperty(state, 'foamyApproves', { get: () => state.sourceKind === 'foamy' && state.peerApproves })
  for (const name of ['distrustPeer', 'resolveSource']) {
    const start = source.indexOf(`  function ${name}(`)
    vm.runInContext(source.slice(start, source.indexOf('\n  }', start) + 4), state)
  }
  state.liveActions = { '10-1': ['Mark as read'] }
  return f
}
test('a Foamy that changes, is not ready or does not state its gate is not asked to run anything', () => {
  const gated = JSON.stringify({ layout: 'foamy-files', version: 2, ready: true, popups: '/p', history: '/h', handled: '/x', state: '/s', commandApproval: true })
  const fresh = sourceService(gated)
  fresh.state.resolveSource()
  assert.equal(fresh.state.foamyApproves, true); assert.deepEqual(plain(fresh.state.liveActions), { '10-1': ['Mark as read'] })
  for (const [why, answer] of [
    ['not ready', JSON.stringify({ layout: 'foamy-files', version: 2, ready: false, commandApproval: true })],
    ['older, without the field', JSON.stringify({ layout: 'foamy-files', version: 2, ready: true, popups: '/p', history: '/h', handled: '/x', state: '/s' })],
    ['no answer', undefined],
  ]) {
    const { state, calls } = sourceService(answer)
    state.sourceKind = 'foamy'
    state.resolveSource()
    assert.equal(state.foamyApproves, false, why); assert.deepEqual(plain(state.liveActions), {}, why)
    assert.equal(state.approvedCommands.state, 'loading', why)
    state.pressAction({ key: '10-1' }, 0)
    assert.ok(!calls.some(call => call[1].startsWith('invoke')), why)
  }
  // An answer about the buttons that arrives after the peer changed counts for nothing.
  const held = []
  const late = service({}, held)
  late.state.foamyApproves = true; late.state.refreshLiveActions()
  late.state.foamyApproves = false
  held.shift()(true, '{"10-1":["Mark as read"]}')
  assert.deepEqual(plain(late.state.liveActions), {})
})

test('a button with an inconclusive outcome stays available and reports the uncertainty', () => {
  for (const [ok, output] of [[false, 'unavailable'], [true, ''], [true, 'unexpected']]) {
    const held = [], { state, calls, events } = service({}, held)
    state.refreshLiveActions()
    held.shift()(true, '{"10-1":["View"]}')
    state.pressAction({ key: '10-1' }, 0)
    held.shift()(ok, output)
    assert.deepEqual(events, [])
    assert.equal(state.focusError, 'Could not confirm whether the notification action ran.')
    assert.deepEqual(plain(state.liveActions), { '10-1': ['View'] })
    assert.deepEqual(calls.map(call => call[1]), ['centerActions', 'invokeCenterActionWithApproval'])
  }
})

// Each look at the peer (distrustPeer) has a number; a reply to a question
// asked under an older one is dropped, so a Foamy that was replaced cannot
// set the source, the gate, the buttons or the list, or report an error.
test('a late reply from a replaced Foamy changes nothing', () => {
  const gated = JSON.stringify({ layout: 'foamy-files', version: 2, ready: true, popups: '/p', history: '/h', handled: '/x', state: '/s', commandApproval: true })
  const older = JSON.stringify({ layout: 'foamy-files', version: 2, ready: true, popups: '/p', history: '/h', handled: '/x', state: '/s' })
  // Answers the oldest open question `method`, or with `last` the newest.
  const answer = (pending, calls, method, ok, output, last) => {
    const open = calls.map((call, at) => at).filter(at => calls[at][1] === method && !calls[at].answered)
    const at = last ? open.at(-1) : open[0]
    calls[at].answered = true
    pending[at](ok, output)
  }
  // The old Foamy's storeInfo arrives after the new, older one answered:
  // the gate stays closed and nothing is read from it.
  {
    const held = [], { state, calls } = sourceService(undefined, held)
    state.resolveSource(); state.resolveSource()
    answer(held, calls, 'storeInfo', true, older, true); answer(held, calls, 'storeInfo', true, gated)
    assert.equal(state.foamyApproves, false); assert.deepEqual(state.used, ['foamy'])
    assert.deepEqual(calls.map(call => call[1]), ['storeInfo', 'storeInfo'])
  }
  // At start a first attempt's late failed ping does not drop the Foamy that
  // the second attempt found.
  {
    const held = [], { state, calls } = sourceService(undefined, held)
    state.resolveSource(); answer(held, calls, 'storeInfo', false, '')
    state.resolveSource(); answer(held, calls, 'storeInfo', true, gated)
    answer(held, calls, 'ping', false, '')
    assert.deepEqual(state.used, ['foamy']); assert.equal(state.sourceKind, 'foamy'); assert.equal(state.foamyApproves, true)
  }
  // After the replacement reported ready, the previous Foamy's pending list,
  // labels and removal answers are dropped; the new Foamy's are shown.
  {
    const held = [], { state, calls } = sourceService(undefined, held)
    const list = argv => JSON.stringify({ state: 'ready', error: '', commands: [{ argv, display: argv.join(' '), builtIn: false }] })
    state.resolveSource(); answer(held, calls, 'storeInfo', true, gated)
    state.removeApprovedCommand(['old'])
    state.resolveSource(); answer(held, calls, 'storeInfo', true, gated)
    answer(held, calls, 'approvedCommands', true, list(['old']))
    answer(held, calls, 'centerActions', true, '{"10-1":["Old label"]}')
    answer(held, calls, 'removeApprovedCommand', true, 'busy')
    assert.equal(state.approvedCommands.state, 'loading'); assert.deepEqual(plain(state.liveActions), {})
    assert.equal(state.approvalsError, '')
    answer(held, calls, 'approvedCommands', true, list(['new']))
    answer(held, calls, 'centerActions', true, '{"10-1":["New label"]}')
    assert.deepEqual(plain(state.approvedCommands.commands.map(entry => entry.argv)), [['new']])
    assert.deepEqual(plain(state.liveActions), { '10-1': ['New label'] })
    // No question waits for an answer that will never count.
    assert.equal(calls.filter(call => !call.answered).length, 0)
    // A press the replaced Foamy answers late shows nothing, and the next one goes.
    state.pressAction({ key: '10-1' }, 0)
    state.resolveSource(); answer(held, calls, 'storeInfo', true, gated)
    answer(held, calls, 'invokeCenterActionWithApproval', true, 'approval')
    assert.equal(state.focusError, ''); assert.equal(state.pressingAction, false)
  }
})

// One Service serves every monitor's panel: a delayed answer names the
// visit that pressed, never whichever panel is open when it arrives.
test('a delayed press answer belongs to the visit that pressed', () => {
  const held = []
  const { state, calls, events } = service({}, held)
  state.refreshLiveActions(); held.shift()(true, '{"10-1":["View"],"10-2":["View"]}')
  const first = { name: 'first' }, second = { name: 'second' }
  state.pressAction({ key: '10-1' }, 0, first)
  assert.equal(state.rowAction.visit, first); assert.equal(state.pressingAction, true)
  state.pressAction({ key: '10-2' }, 0, second)
  assert.equal(calls.filter(call => call[1] === 'invokeCenterActionWithApproval').length, 1, 'the second visit waits')
  held.shift()(true, 'invoked')
  assert.deepEqual(events, [{ completed: first }]); assert.equal(state.rowAction, null)
  state.pressAction({ key: '10-2' }, 0, second)
  held.shift()(true, 'unavailable')
  assert.equal(state.focusError, 'This action is no longer available.'); assert.equal(state.lastActionFeedback.visit, second)
})
