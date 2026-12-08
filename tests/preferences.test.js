const test = require('node:test')
const assert = require('node:assert/strict')
const P = require('../Preferences.js')

test('settings validate integers and booleans without coercion and keep scopes separate', () => {
  for (const [scope,key,value] of [['center','keepDays',30],['center','browserGrouping','hostname'],['popups','normalTimeoutSec',120],['popups','compact',false]]) assert.equal(P.valid(scope,key,value),true)
  for (const [scope,key,value] of [['center','keepDays',0],['center','keepDays',1.2],['center','maxItems',49],['popups','normalTimeoutSec',0],['popups','normalTimeoutSec',true],['popups','compact','false'],['popups','browserGrouping','hostname'],['center','groupDuplicates',true],['missing','compact',true]]) assert.equal(P.valid(scope,key,value),false)
  assert.equal(P.value('center',{},'compact'),false)
  assert.equal(P.value('popups',{},'compact'),true)
})
test('units are their own field, never part of a label', () => {
  assert.equal(P.field('center','keepDays').unit, 'days')
  assert.equal(P.field('popups','normalTimeoutSec').unit, 's')
  assert.equal(P.field('center','maxItems').unit, undefined)
  assert.equal(P.field('center','maxItems').step, 50)
  for (const f of [...P.centerFields, ...P.popupFields]) assert.doesNotMatch(f.label, /\(/, f.key)
})
function panelFixture() {
  const fs = require('node:fs'), vm = require('node:vm')
  const panel = fs.readFileSync(require('node:path').join(__dirname, '../Panel.qml'), 'utf8')
  const take = head => { const start = panel.indexOf(head); assert.ok(start >= 0, head); const indent = head.match(/^ */)[0]; return panel.slice(start, panel.indexOf('\n' + indent + '}', start) + indent.length + 2) }
  const saves = [], calls = [], later = [], failed = []
  const prefs = {
    error: '', lastFailed: null, saving: false, busy: false, current: null, canRetry: false,
    save(key, value) {
      if (!P.valid('center', key, value)) {
        this.error = "That value isn't allowed."
        ctx.preferenceFailed('center', key, value)
        return false
      }
      this.error = ''
      saves.push([key, value])
      return true
    },
    retry() { saves.push(['retry']) }
  }
  const ctx = vm.createContext({
    Preferences: P, moduleName: "foamy.notification-center", Plugin: { ServiceRegistry: { popupPreferenceEdited() {}, centerPreferenceEdited() {} } }, prefs, store: {}, editingSettings: true,
    popupGeneration: 0, pendingPopupPreferences: {}, activePopupSave: null,
    peerSaveError: '', peerLastFailed: null,
    popupSettings: {}, popupPending: {}, popupSettingsAvailable: false, popupSettingsLoading: false,
    tr: s => s, console: { warn() {} }, JSON, Object, String, Error,
    Qt: { callLater(fn) { later.push(fn) } }, preferenceFailed: (scope, key, value) => failed.push([scope, key, value]),
    peer: { call(target, method, args, done) { calls.push({ target, method, args: Array.from(args), done }) } }
  })
  ctx.root = ctx
  Object.defineProperty(ctx, 'settingsError', { get() { return prefs.error || ctx.peerSaveError } })
  for (const name of ['savePreference', 'flushPopupPreferences', 'checkPopupSave', 'finishPopupPreference', 'parsePopupPreferences', 'applyPopupPreferences', 'reloadPopupPreferences'])
    vm.runInContext(take(`  function ${name}(`), ctx)
  vm.runInContext(take('    function onPeerPreferencesChanged() {'), ctx)
  const drain = () => { while (later.length) later.shift()() }
  const popupReply = (overrides = {}, extra = {}) => JSON.stringify({
    settings: { ...Object.fromEntries(P.popupFields.map(f => [f.key, f.defaultValue])), ...overrides },
    ...extra
  })

  return { ctx, saves, calls, failed, drain, popupReply }
}

test('center saves delegate to FoamyPrefsQueue; popup saves go to Foamy with a generation counter that rejects stale replies', () => {
  const { ctx, saves, calls, failed, drain, popupReply } = panelFixture()
  // Center saves go straight to FoamyPrefsQueue; invalid values report failure for saveFailed().
  ctx.savePreference('center', 'keepDays', 31)
  assert.deepEqual(saves, [['keepDays', 31]])
  assert.equal(calls.length, 0)
  ctx.savePreference('center', 'keepDays', 0)
  assert.equal(ctx.settingsError, "That value isn't allowed.")
  assert.deepEqual(failed.pop(), ['center', 'keepDays', 0])

  // Stale reloadPopupPreferences reply started before a popup edit cannot overwrite the edit.
  ctx.reloadPopupPreferences()
  assert.equal(calls.length, 1); assert.equal(calls[0].method, 'preferences')
  const staleRead = calls[0].done
  ctx.savePreference('popups', 'compact', false)
  assert.equal(ctx.popupPending.compact, false)
  staleRead(true, popupReply({ compact: true }))
  assert.equal(ctx.popupSettings.compact, undefined, 'stale read before edit must be dropped')
  drain()
  // The queued popup save now dispatches after the stale read drained.
  assert.equal(calls.at(-1).method, 'setPreference')
  assert.deepEqual(calls.at(-1).args, ['compact', ' false'])
  const firstSaveGen = ctx.activePopupSave.gen
  calls.at(-1).done(true, 'saving\n')

  // Queued popup edits while one is in flight collapse per key.
  ctx.savePreference('popups', 'normalTimeoutSec', 10)
  ctx.savePreference('popups', 'normalTimeoutSec', 15)
  assert.equal(ctx.popupPending.normalTimeoutSec, 15)

  // Suppose the first save times out on the 5 s deadline, and its late peer reply lands later:
  // the late reply for firstSaveGen must be ignored and must not finish the second save.
  ctx.onPeerPreferencesChanged()
  const staleSavePoll = calls.at(-1).done
  ctx.onPeerPreferencesChanged()
  ctx.finishPopupPreference(firstSaveGen, false, null)
  assert.deepEqual(failed.pop(), ['popups', 'compact', false])
  drain()
  // Second save (normalTimeoutSec=15) is now active with a newer generation.
  assert.equal(ctx.activePopupSave.key, 'normalTimeoutSec')
  assert.equal(ctx.activePopupSave.value, 15)
  const nextWrite = calls.at(-1)
  staleSavePoll(true, popupReply({ compact: false }))
  assert.equal(calls.at(-1), nextWrite, 'a timed-out read must discard its queued check')
  assert.equal(ctx.activePopupSave.key, 'normalTimeoutSec', 'late reply from timed-out save ignored')
  const acknowledge = calls.at(-1).done
  ctx.onPeerPreferencesChanged()
  acknowledge(true, 'saving')
  assert.throws(() => acknowledge(true, 'saving'), /Popup save acknowledgment while /)
  assert.equal(calls.at(-1).method, 'preferences', 'an early change still checks the saved value')
  calls.at(-1).done(true, popupReply({ normalTimeoutSec: 15 }))
  assert.equal(ctx.activePopupSave, null)
  assert.equal(ctx.popupSettings.normalTimeoutSec, 15)
  assert.deepEqual(Object.keys(ctx.popupPending), [])
  drain()
  // Trailing reload settles cleanly.
  if (ctx.popupSettingsLoading) calls.at(-1).done(true, popupReply({ normalTimeoutSec: 15 }))

  // Invalid popup setting reports error AND emits preferenceFailed so number/choice fields reset.
  ctx.savePreference('popups', 'normalTimeoutSec', 0)
  assert.equal(ctx.settingsError, 'Invalid setting.')
  assert.deepEqual(failed.pop(), ['popups', 'normalTimeoutSec', 0])
})
for (const newerFirst of [false, true]) {
  test(`a superseded matching read cannot confirm a popup save (newer reply released first: ${newerFirst})`, () => {
    const { ctx, calls, popupReply } = panelFixture()
    ctx.savePreference('popups', 'normalTimeoutSec', 15)
    calls.shift().done(true, 'saving')
    ctx.onPeerPreferencesChanged()
    const older = calls.shift()
    ctx.onPeerPreferencesChanged()

    // Deliver any overlapping read in the chosen order. A serialized peer
    // starts its fresh read only after the old callback returns.
    const releaseNewer = () => calls.shift().done(true, popupReply({ normalTimeoutSec: 8 }))
    const newerAlreadyReleased = newerFirst && calls.length > 0
    if (newerAlreadyReleased) releaseNewer()
    older.done(true, popupReply({ normalTimeoutSec: 15 }))
    if (!newerAlreadyReleased) releaseNewer()
    assert.equal(ctx.popupPending.normalTimeoutSec, 15, 'the newer mismatch keeps the edit pending')

    ctx.onPeerPreferencesChanged()
    for (let i = 0; i < 32; i++) ctx.onPeerPreferencesChanged()
    assert.equal(calls.length, 1, 'a burst shares the outstanding preferences read')
    calls.shift().done(false, '')
    assert.equal(calls.length, 1, 'a change during the read requests one fresh result')
    assert.equal(ctx.settingsError, '', 'a superseded failure cannot roll back the edit')
    calls.shift().done(true, popupReply({ normalTimeoutSec: 15 }))
    assert.equal(ctx.popupSettings.normalTimeoutSec, 15, 'the fresh matching result confirms the save')
    assert.equal(ctx.activePopupSave, null)
    assert.equal(calls.length, 0)
  })
}

test('the manifest declares exactly the settings the panel reads, and its defaults agree', () => {
  const bar = require('../manifest.json').barWidget
  // The keys Panel.qml reads with setting() or prefs.value(); a key the panel dropped fails here.
  const read = ['panelWidth', 'listHeight', 'badge', 'keepDays', 'maxItems', 'clickAction', 'compact', 'useBrowserFavicons', 'browserGrouping', 'showBody', 'showPreview']
  assert.deepEqual(bar.schema.map(f => f.key).sort(), [...read].sort())
  assert.deepEqual(Object.keys(bar.defaults).sort(), [...read].sort())
  for (const f of bar.schema) assert.deepEqual(bar.defaults[f.key], f.defaultValue, f.key)
  // The settings the center edits itself agree with the manifest the host edits.
  for (const f of P.centerFields) {
    const declared = bar.schema.find(entry => entry.key === f.key)
    for (const name of ['type', 'defaultValue', 'options', 'min', 'max']) assert.deepEqual(declared[name], f[name], `${f.key}.${name}`)
    if (f.type === 'integer') assert.equal(declared.step || 1, f.step || 1, `${f.key}.step`)
  }
})
