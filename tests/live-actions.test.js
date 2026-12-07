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
    Model, sourceKind: 'foamy', peerGeneration: 0, liveActions: {}, liveActionsLoading: false, liveActionsAgain: false,
    rowAction: null, lastActionFeedback: null, focusProc: { running: false },
    focusCompleted(visit) { events.push(visit === undefined || visit === null ? 'completed' : { completed: visit }) },
    peer: { call(target, method, args, done) { calls.push([target, method, Array.from(args)]); if (held) held.push(done); else done(true, answers[method]) } }
  })
  state.root = state
  readonlyBinding(source, 'pressingAction', state)
  readonlyBinding(source, 'focusError', state)
  for (const name of ['startRowAction', 'actionFailed', 'refreshLiveActions', 'pressAction', 'finishLiveAction', 'distrustPeer']) {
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
  state.sourceKind = 'stock'; state.refreshLiveActions()
  assert.deepEqual(plain(state.liveActions), {}); assert.equal(calls.length, 1)
})

test('a button press is delegated to Foamy by key and index', () => {
  const { state, calls, events } = service({ centerActions: '{"10-1":["View","Mark as read"]}', invokeCenterAction: 'invoked' })
  state.refreshLiveActions()
  state.pressAction({ key: '10-1' }, 2); state.pressAction({ key: '../x' }, 0); state.pressAction({ key: '11-1' }, 0)
  assert.equal(calls.length, 1, 'only listed buttons are pressed')
  state.pressAction({ key: '10-1' }, 1)
  assert.deepEqual(calls[1], ['foamy.notifications', 'invokeCenterAction', ['10-1', '1']])
  assert.deepEqual(events, ['completed']); assert.equal(state.focusError, '')
})

test('an action that expired meanwhile says so and refreshes the buttons', () => {
  const { state, calls, events } = service({ centerActions: '{"10-1":["Mark as read"]}', invokeCenterAction: 'unavailable' })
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
  assert.equal(count('invokeCenterAction'), 0)
  state.rowAction = null
  state.pressAction({ key: '10-1' }, 0); state.pressAction({ key: '10-1' }, 0)
  assert.equal(count('invokeCenterAction'), 1)
  held.shift()(true, 'busy')
  assert.equal(state.focusError, 'This notification is already being opened. Try again.')
  assert.equal(count('centerActions'), 3)
  // Once Foamy answered, the next press goes through.
  held.shift()(true, '{"10-1":["View"]}')
  state.pressAction({ key: '10-1' }, 0)
  assert.equal(count('invokeCenterAction'), 2)
})

// Foamy replaced while a press waits: the new Foamy may take a press at once,
// and the old answer neither ends that press nor says anything.
test('a press waiting on a replaced Foamy lets the next press go and its answer counts for nothing', () => {
  const held = []
  const { state, calls, events } = service({}, held)
  const presses = () => calls.filter(call => call[1] === 'invokeCenterAction').length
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

// A Foamy that is changing or not ready gets no clicks or presses.
function sourceService(storeInfo, held) {
  const f = service({ centerActions: '{"10-1":["Mark as read"]}', invokeCenterAction: 'invoked', storeInfo }, held)
  const { state } = f
  Object.assign(state, { sourceInfo: {}, retries: 0, used: [], sourceRetry: { restart() { state.retries++ } },
    useSource(kind, info) { state.used.push(kind); state.sourceKind = kind; state.sourceInfo = info } })
  for (const name of ['distrustPeer', 'resolveSource']) {
    const start = source.indexOf(`  function ${name}(`)
    vm.runInContext(source.slice(start, source.indexOf('\n  }', start) + 4), state)
  }
  state.liveActions = { '10-1': ['Mark as read'] }
  return f
}
test('a ready Foamy is used without an extra capability flag; changing and unavailable peers are not', () => {
  const ready = JSON.stringify({ layout: 'foamy-files', version: 2, ready: true, popups: '/p', history: '/h', handled: '/x', state: '/s' })
  const fresh = sourceService(ready)
  fresh.state.resolveSource()
  assert.equal(fresh.state.sourceKind, 'foamy'); assert.deepEqual(plain(fresh.state.liveActions), { '10-1': ['Mark as read'] })
  for (const [why, answer] of [
    ['not ready', JSON.stringify({ layout: 'foamy-files', version: 2, ready: false })],
    ['no answer', undefined],
  ]) {
    const { state, calls } = sourceService(answer)
    state.sourceKind = 'foamy'
    state.resolveSource()
    assert.deepEqual(plain(state.liveActions), {}, why)
    state.pressAction({ key: '10-1' }, 0)
    assert.ok(!calls.some(call => call[1].startsWith('invoke')), why)
  }
  // An answer about the buttons that arrives after the peer changed counts for nothing.
  const held = []
  const late = service({}, held)
  late.state.refreshLiveActions()
  late.state.sourceKind = 'stock'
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
    assert.deepEqual(calls.map(call => call[1]), ['centerActions', 'invokeCenterAction'])
  }
})

// Each look at the peer (distrustPeer) has a number; a reply to a question
// asked under an older one is dropped, so a Foamy that was replaced cannot
// set the source or buttons, or report an error.
test('a late reply from a replaced Foamy changes nothing', () => {
  const ready = JSON.stringify({ layout: 'foamy-files', version: 2, ready: true, popups: '/p', history: '/h', handled: '/x', state: '/s' })
  const stock = JSON.stringify({ layout: 'other', version: 1, ready: true })
  // Answers the oldest open question `method`, or with `last` the newest.
  const answer = (pending, calls, method, ok, output, last) => {
    const open = calls.map((call, at) => at).filter(at => calls[at][1] === method && !calls[at].answered)
    const at = last ? open.at(-1) : open[0]
    calls[at].answered = true
    pending[at](ok, output)
  }
  // The old Foamy's storeInfo arrives after the new source answered.
  {
    const held = [], { state, calls } = sourceService(undefined, held)
    state.resolveSource(); state.resolveSource()
    answer(held, calls, 'storeInfo', true, stock, true); answer(held, calls, 'storeInfo', true, ready)
    answer(held, calls, 'ping', false, '')
    assert.deepEqual(state.used, ['stock'])
    assert.deepEqual(calls.map(call => call[1]), ['storeInfo', 'storeInfo', 'ping'])
  }
  // At start a first attempt's late failed ping does not drop the Foamy that
  // the second attempt found.
  {
    const held = [], { state, calls } = sourceService(undefined, held)
    state.resolveSource(); answer(held, calls, 'storeInfo', false, '')
    state.resolveSource(); answer(held, calls, 'storeInfo', true, ready)
    answer(held, calls, 'ping', false, '')
    assert.deepEqual(state.used, ['foamy']); assert.equal(state.sourceKind, 'foamy')
  }
  // After the replacement reported ready, the previous Foamy's pending labels
  // are dropped and the new Foamy's are shown.
  {
    const held = [], { state, calls } = sourceService(undefined, held)
    state.resolveSource(); answer(held, calls, 'storeInfo', true, ready)
    state.resolveSource(); answer(held, calls, 'storeInfo', true, ready)
    answer(held, calls, 'centerActions', true, '{"10-1":["Old label"]}')
    assert.deepEqual(plain(state.liveActions), {})
    answer(held, calls, 'centerActions', true, '{"10-1":["New label"]}')
    assert.deepEqual(plain(state.liveActions), { '10-1': ['New label'] })
    // No question waits for an answer that will never count.
    assert.equal(calls.filter(call => !call.answered).length, 0)
    // A press the replaced Foamy answers late shows nothing, and the next one goes.
    state.pressAction({ key: '10-1' }, 0)
    state.resolveSource(); answer(held, calls, 'storeInfo', true, ready)
    answer(held, calls, 'invokeCenterAction', true, 'invoked')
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
  assert.equal(calls.filter(call => call[1] === 'invokeCenterAction').length, 1, 'the second visit waits')
  held.shift()(true, 'invoked')
  assert.deepEqual(events, [{ completed: first }]); assert.equal(state.rowAction, null)
  state.pressAction({ key: '10-2' }, 0, second)
  held.shift()(true, 'unavailable')
  assert.equal(state.focusError, 'This action is no longer available.'); assert.equal(state.lastActionFeedback.visit, second)
})
