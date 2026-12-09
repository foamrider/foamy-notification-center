// The store helper's frozen contract: the exact bytes each subcommand prints,
// and the formats of the files it keeps (archive rows, tombstones, the clear
// line, the retention watermark, the seen stamp). Existing archives and
// tombstones written by earlier versions must stay valid, so hashes and source
// tags are checked against independent computations.
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {spawnSync} = require('node:child_process')
const helper = require('./helper.cjs')

const sha = text => crypto.createHash('sha256').update(text).digest('hex')
const cksum = text => spawnSync('cksum', [], {input: text, encoding: 'utf8'}).stdout.split(' ')[0]

function fixture(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-contract-'))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  const source = path.join(dir, 'source'), store = path.join(dir, 'store')
  fs.mkdirSync(path.join(source, 'history'), {recursive: true})
  const env = {...process.env, HOME: path.join(dir, 'home'), NC_SRC_DIR: source, NC_SRC_HISTORY: path.join(source, 'history'),
    NC_STORE: store, NC_PREVIEWS: '0', ...extra}
  const exec = (args, more = {}) => helper.spawnSync(args, {env: {...env, ...more}, encoding: 'utf8', timeout: 10000})
  const out = (...args) => { const r = exec(args); assert.equal(r.status, 0, r.stderr + r.stdout); return r.stdout }
  const file = name => path.join(store, name)
  return {dir, source, store, env, exec, out, file, read: name => fs.readFileSync(file(name), 'utf8')}
}

test('every subcommand prints exactly one JSON line', t => {
  const f = fixture(t)
  assert.equal(f.out('sync'), '{"ok":true,"synced":true}\n')
  assert.equal(f.out('list'), '[]\n')
  assert.equal(f.out('seen'), '{"ok":true,"seen":0}\n')
  assert.equal(f.out('seen', '1730000000123'), '{"ok":true,"seen":1730000000123}\n')
  assert.equal(f.read('seen'), '1730000000123\n')
  assert.equal(f.out('seen'), '{"ok":true,"seen":1730000000123}\n')
  assert.equal(f.out('unread'), '{"ok":true,"unread":0}\n')
  assert.equal(f.out('seed', '3'), '{"ok":true,"seeded":3}\n')
  assert.equal(f.out('unread'), '{"ok":true,"unread":3}\n')
  const keys = f.read('archive.jsonl').trim().split('\n').map(line => JSON.parse(line).key)
  assert.equal(f.out('remove', keys[0], keys[1]), `{"ok":true,"removed":"${keys[0]}","count":2}\n`)
  assert.equal(f.out('backfill'), '{"ok":true,"filled":0}\n')
  assert.equal(f.out('prune'), '{"ok":true,"pruned":true}\n')
  assert.equal(f.out('clear'), '{"ok":true,"cleared":true}\n')
  assert.equal(f.out('clear', '1000'), '{"ok":true,"cleared":true}\n')
  assert.equal(f.out('list', '5'), '[]\n')
  assert.equal(f.out('picture', '1-1', 'a'.repeat(64)), '{"ok":true,"file":"","copy":false,"edit":false,"revision":""}\n')
  assert.equal(f.out('opened', '1-1', 'a'.repeat(64)), '{"ok":true,"removed":false,"cleaned":true}\n')
})

test('the archive carries only valid action revisions and replaces the owner on update', t => {
  const f = fixture(t)
  const timestamp = Date.now()
  const source = path.join(f.source, timestamp + '-1.json')
  for (const actionRevision of ['first.Owner-1', '_'.repeat(128), undefined, '', 'x'.repeat(129), 'bad/name', 23]) {
    fs.writeFileSync(source, JSON.stringify({ timestamp, app: 'Chat', actionRevision }))
    f.out('sync')
    const [row] = JSON.parse(f.out('list'))
    const valid = actionRevision === 'first.Owner-1' || actionRevision === '_'.repeat(128)
    assert.equal(row.actionRevision, valid ? actionRevision : undefined)
    if (actionRevision === 'first.Owner-1') {
      // An older Center already ingested these bytes and skipped the field.
      const archive = JSON.parse(f.read('archive.jsonl'))
      delete archive.actionRevision
      fs.writeFileSync(f.file('archive.jsonl'), JSON.stringify(archive) + '\n')
      f.out('sync')
      assert.equal(JSON.parse(f.out('list'))[0].actionRevision, actionRevision)
    }
  }
})

test('failures print {"ok":false,"error":…} and exit 1; unknown commands exit 64 without output', t => {
  const f = fixture(t)
  for (const [args, error] of [
    [['list', 'x'], 'list limit must be a nonnegative integer'],
    [['list', '-1'], 'list limit must be a nonnegative integer'],
    [['list', '10', 'q'.repeat(257)], 'search is too long'],
    [['remove'], 'remove needs a key'],
    [['remove', '1-1', '../x'], 'invalid notification key'],
    [['remove', 'stock-' + 'a'.repeat(121)], 'invalid notification key'],
    [['clear', 'x'], 'clear cutoff must be a millisecond timestamp'],
    [['clear', '12345678901234567'], 'clear cutoff must be a millisecond timestamp'],
    [['picture'], 'picture needs a key and a revision'],
    [['picture', '1-1'], 'picture needs a key and a revision'],
    [['picture', '1-1', 'a'.repeat(64), 'x'], 'picture needs a key and a revision'],
    [['picture', '../x', 'a'.repeat(64)], 'invalid notification key'],
    [['picture', '', 'a'.repeat(64)], 'invalid notification key'],
    [['picture', '1-1', 'A'.repeat(64)], 'invalid revision'],
    [['picture', '1-1', 'a'.repeat(63)], 'invalid revision'],
    [['opened', '1-1'], 'opened needs a key and a revision'],
    [['opened', '1-1', 'a'.repeat(64), 'x'], 'opened needs a key and a revision'],
    [['opened', '../x', 'a'.repeat(64)], 'invalid notification key'],
    [['opened', '1-1', 'a'.repeat(63)], 'invalid revision'],
    [['opened', '1-1', 'A'.repeat(64)], 'invalid revision'],
    [['opened', '1-1', ''], 'invalid revision'],
  ]) {
    const r = f.exec(args)
    assert.equal(r.status, 1, args.join(' '))
    assert.equal(r.stdout, JSON.stringify({ok: false, error}) + '\n', args.join(' '))
  }
  assert.equal(f.out('list', '10', 'q'.repeat(256)), '[]\n')
  assert.equal(f.out('remove', 'stock-' + 'a'.repeat(120)), `{"ok":true,"removed":"stock-${'a'.repeat(120)}","count":1}\n`)
  // An archive that cannot be read is a failure, never "nothing to open".
  fs.rmSync(f.file('archive.jsonl'), {force: true})
  fs.mkdirSync(f.file('archive.jsonl'))
  const unreadable = f.exec(['picture', '1-1', 'a'.repeat(64)])
  assert.equal(unreadable.status, 1)
  assert.equal(unreadable.stdout, JSON.stringify({ok: false, error: 'cannot read notification archive'}) + '\n')
  fs.rmdirSync(f.file('archive.jsonl'))
  for (const args of [[], ['nonsense']]) {
    const r = f.exec(args)
    assert.equal(r.status, 64)
    assert.equal(r.stdout, '')
    assert.match(r.stderr, /the store behind the Omarchy notification center/)
  }
  // The store cannot be created: still JSON, and one fixed text, which the
  // panel shows through its catalog (the watcher's error line). The path goes
  // to standard error.
  fs.writeFileSync(path.join(f.dir, 'blocker'), '')
  const store = path.join(f.dir, 'blocker', 'store')
  for (const command of ['list', 'watch']) {
    const blocked = f.exec([command], {NC_STORE: store})
    assert.equal(blocked.status, 1, command)
    assert.equal(blocked.stdout, JSON.stringify({ok: false, error: 'cannot create notification store'}) + '\n', command)
    assert.ok(blocked.stderr.includes(store), `${command}: ${blocked.stderr}`)
  }
})

test('an ingested row has a fixed key order, keeps number literals and hashes its source text', t => {
  const f = fixture(t)
  const stamp = Date.now() - 1000, key = `${stamp}-7`
  const text = `{"timestamp":${stamp},"app":"Café\\u007f","appIcon":"slack","summary":"S","body":"B","desktopEntry":"d","glyph":"g","urgency":2.50,"originalId":7}\n\n`
  fs.writeFileSync(path.join(f.source, `${key}.json`), text)
  f.out('sync')
  const lines = f.read('archive.jsonl').split('\n')
  assert.equal(lines.length, 2)
  const listed = '{"key":"' + key + '","imageFormat":1,"sourceHash":"' + sha(text.replace(/\n+$/, '')) + '","stockHash":"",' +
    '"assetsHash":"' + sha('slack\n\n\n0\n') + '","assetSources":"' + sha('slack\n\n\n0\n') + '",' +
    '"desktopEntry":"d","app":"Café\\u007f","appIcon":"slack","summary":"S","body":"B","image":"","preview":"","file":"",' +
    '"fileAction":"","glyph":"g","urgency":2.50,"timestamp":' + stamp + '}'
  assert.equal(lines[0], listed)
  // The panel's copy adds the row's revision: the SHA-256 of its archive line.
  assert.equal(f.out('list'), '[' + listed.slice(0, -1) + ',"revision":"' + sha(listed) + '"}]\n')
  // Unchanged source, unchanged archive (no rewrite, no re-ingest).
  const before = fs.statSync(f.file('archive.jsonl'), {bigint: true}).mtimeNs
  f.out('sync')
  assert.equal(fs.statSync(f.file('archive.jsonl'), {bigint: true}).mtimeNs, before)
})

test('a source timestamp that is not a positive millisecond number is archived as the key\'s stamp', t => {
  const f = fixture(t)
  const stamp = Date.now() - 1000
  // Microseconds, nanoseconds and 1e14 itself are past the bound stock rows have (below 1e11 s).
  const values = ['"1730000000000"', '"x"', '[1]', '{"ms":1}', 'true', 'null', '0', '-5', `${stamp}000`, `${stamp}000000`, '1e14']
  values.forEach((value, i) =>
    fs.writeFileSync(path.join(f.source, `${stamp}-${i + 1}.json`), `{"timestamp":${value},"app":"A","summary":"S${i + 1}"}`))
  f.out('sync')
  const archived = f.read('archive.jsonl').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(archived.length, values.length)
  for (const row of archived) assert.equal(row.timestamp, stamp, `${row.key}: ${JSON.stringify(row.timestamp)}`)
  // The list, the unread count and Clear all read every row as that number.
  assert.equal(JSON.parse(f.out('list')).length, values.length)
  f.out('seen', String(stamp - 1))
  assert.equal(f.out('unread'), `{"ok":true,"unread":${values.length}}\n`)
  f.out('clear')
  assert.equal(f.out('list'), '[]\n')
  assert.equal(f.read('archive.jsonl'), '')
})

test('an archived timestamp that readers cannot order is repaired to the key\'s stamp', t => {
  const f = fixture(t)
  const stamp = Date.now() - 1000
  // What an older helper archived from a daemon other than Foamy. The source
  // files stay unchanged, so sync does not ingest them again.
  const values = ['"1730000000000"', '[1]', '{"ms":1}', 'true', `${stamp}000`]
  values.forEach((_, i) =>
    fs.writeFileSync(path.join(f.source, `${stamp}-${i + 1}.json`), `{"timestamp":${stamp},"app":"A","summary":"S${i + 1}"}`))
  const kept = `${stamp}-9`
  fs.writeFileSync(path.join(f.source, `${kept}.json`), `{"timestamp":${stamp - 5},"app":"A","summary":"kept"}`)
  f.out('sync')
  const lines = f.read('archive.jsonl').trim().split('\n')
  assert.equal(lines.length, values.length + 1)
  const old = lines.map(line => {
    const key = JSON.parse(line).key
    return key === kept ? line : line.replace(`"timestamp":${stamp}}`, `"timestamp":${values[Number(key.split('-')[1]) - 1]}}`)
  })
  assert.equal(old.filter((line, i) => line !== lines[i]).length, values.length)
  fs.writeFileSync(f.file('archive.jsonl'), old.join('\n') + '\n')
  const listed = JSON.parse(f.out('list'))
  assert.equal(listed.length, values.length + 1)
  for (const row of listed) assert.equal(row.timestamp, row.key === kept ? stamp - 5 : stamp, row.key)
  assert.deepEqual(f.read('archive.jsonl').trim().split('\n'), lines)
  f.out('seen', String(stamp - 1))
  assert.equal(f.out('unread'), `{"ok":true,"unread":${values.length}}\n`)
  f.out('clear')
  assert.equal(f.out('list'), '[]\n')
  assert.equal(f.read('archive.jsonl'), '')
})

test('a key whose stamp is past the timestamp bound gives timestamp 0, so list does not rewrite the archive each time', t => {
  const f = fixture(t)
  const stamp = Date.now() - 1000
  // A daemon other than Foamy that names its files in microseconds. With
  // timestamp 0 the rows are past retention, so sync does not keep them.
  fs.writeFileSync(path.join(f.source, `${stamp}000-1.json`), `{"timestamp":${stamp}000,"app":"A","summary":"S1"}`)
  fs.writeFileSync(path.join(f.source, `${stamp}000-2.json`), '{"app":"A","summary":"S2"}')
  f.out('sync')
  assert.equal(f.read('archive.jsonl'), '')
  // An older helper archived such a row with a timestamp readers cannot order.
  fs.writeFileSync(f.file('archive.jsonl'), `{"key":"${stamp}000-3","app":"A","summary":"S3","timestamp":"x"}\n`)
  assert.equal(f.out('list'), '[]\n')
  assert.equal(JSON.parse(f.read('archive.jsonl')).timestamp, 0)
  // Each rewrite wakes the watcher, whose storeChanged starts the next list.
  const stat = () => { const s = fs.statSync(f.file('archive.jsonl'), {bigint: true}); return [s.ino, s.mtimeNs] }
  const before = stat()
  f.out('list')
  f.out('list')
  assert.deepEqual(stat(), before)
})

test('the assets hash covers each sender file as stat -L prints it', t => {
  const f = fixture(t)
  const stamp = Date.now() - 1000, key = `${stamp}-8`
  const note = path.join(f.dir, 'not-an-image.txt')
  fs.writeFileSync(note, 'plain text')
  fs.writeFileSync(path.join(f.source, `${key}.json`), JSON.stringify({timestamp: stamp, app: 'A', summary: 'S', image: note}))
  const r = f.exec(['sync'])
  assert.equal(r.status, 0)
  assert.match(r.stderr, /image_rejected/)
  const row = JSON.parse(f.read('archive.jsonl'))
  const stat = spawnSync('stat', ['-Lc', '%d:%i:%s:%y:%z', '--', note], {encoding: 'utf8'}).stdout
  assert.equal(row.assetSources, sha(`\n${note}\n\n0\n`))
  assert.equal(row.assetsHash, sha(`\n${note}\n\n0\n` + stat))
  assert.equal(row.image, '')
})

test('an image Foamy names by a percent-encoded file URL is copied from the file it names', t => {
  const f = fixture(t)
  // foamy-notifications writes file:// and the path with each byte outside
  // A-Za-z0-9_.-~!'()*/ percent-encoded: encodeURIComponent of each part.
  const url = file => 'file://' + file.split('/').map(encodeURIComponent).join('/')
  const dir = path.join(f.dir, 'a b', 'ü'), literal = path.join(f.dir, 'x%20y')
  const icon = path.join(dir, 'icon.png'), picture = path.join(dir, 'picture.png'), plain = path.join(literal, 'picture.png')
  for (const file of [icon, picture, plain]) {
    fs.mkdirSync(path.dirname(file), {recursive: true})
    const made = spawnSync('magick', ['-size', '1x1', 'xc:red', file], {encoding: 'utf8'})
    assert.equal(made.status, 0, made.stderr)
  }
  const stamp = Date.now() - 1000, foamy = `${stamp}-1`, other = `${stamp}-2`
  const row = {timestamp: stamp, app: 'A', summary: 'S', appIcon: url(icon), image: url(picture)}
  fs.writeFileSync(path.join(f.source, `${foamy}.json`), JSON.stringify(row))
  // A plain path is the file's own name: its "%20" is not a space.
  fs.writeFileSync(path.join(f.source, `${other}.json`), JSON.stringify({timestamp: stamp, app: 'A', summary: 'T', image: plain}))
  f.out('sync')
  const rows = Object.fromEntries(f.read('archive.jsonl').trim().split('\n').map(line => [JSON.parse(line).key, JSON.parse(line)]))
  const copy = (key, slot) => `file://${f.store}/images/${key}-${slot}.png`
  assert.equal(rows[foamy].appIcon, copy(foamy, 'appIcon'))
  assert.equal(rows[foamy].image, copy(foamy, 'image'))
  assert.equal(rows[other].image, copy(other, 'image'))
  for (const [key, slot] of [[foamy, 'appIcon'], [foamy, 'image'], [other, 'image']])
    assert.ok(fs.statSync(f.file(`images/${key}-${slot}.png`)).size > 0, `${key}-${slot}`)
  // The assets hash takes the stat of the files the URLs name.
  const stat = file => spawnSync('stat', ['-Lc', '%d:%i:%s:%y:%z', '--', file], {encoding: 'utf8'}).stdout
  const sources = `${row.appIcon}\n${row.image}\n\n0\n`
  assert.equal(rows[foamy].assetsHash, sha(sources + stat(icon) + stat(picture)))
  // A sender file that is still there but no longer an image is a changed
  // image, not a cleanup: its old copy is not kept.
  fs.writeFileSync(icon, 'not an image')
  fs.writeFileSync(path.join(f.source, `${foamy}.json`), JSON.stringify({...row, body: 'changed'}))
  const changed = f.exec(['sync'])
  assert.equal(changed.status, 0, changed.stderr)
  const after = f.read('archive.jsonl').trim().split('\n').map(line => JSON.parse(line)).find(entry => entry.key === foamy)
  assert.deepEqual([after.body, after.appIcon, after.image], ['changed', '', copy(foamy, 'image')])
})

test('tombstones, the clear line and the retention watermark keep their formats', t => {
  const f = fixture(t, {NC_MAX_ITEMS: '1'})
  const now = Date.now(), a = `${now - 3000}-1`, b = `${now - 2000}-2`, c = `${now - 1000}-3`
  for (const [key, ts] of [[a, now - 3000], [b, now - 2000], [c, now - 1000]])
    fs.writeFileSync(path.join(f.source, 'history', `${key}.json`), JSON.stringify({timestamp: ts, app: 'T', summary: key}))
  f.out('sync')
  assert.deepEqual(JSON.parse(f.out('list')).map(row => row.key), [c])
  assert.equal(f.read('pruned_through'), `${now - 2000} ${b}\n`)
  const before = Date.now()
  f.out('remove', c, '1-1', 'stock-x')
  const tag = cksum(f.source)
  const stones = f.read('dismissed').trim().split('\n').map(line => line.split(' '))
  assert.deepEqual(stones.map(s => [s[0], s[1], s[3]]), [[c, String(now - 1000), tag], ['1-1', '1', tag], ['stock-x', '0', tag]])
  for (const s of stones) assert.ok(Number(s[2]) >= before && Number(s[2]) <= Date.now())
  f.out('clear', String(now - 500))
  assert.equal(f.read('cleared_at'), `${now - 500}\n`)
  for (const name of ['archive.jsonl', 'dismissed', 'seen', 'cleared_at', 'pruned_through', 'lock'])
    if (fs.existsSync(f.file(name))) assert.equal(fs.statSync(f.file(name)).mode & 0o777, 0o600, name)
  for (const dir of ['', 'images']) assert.equal(fs.statSync(f.file(dir)).mode & 0o777, 0o700, dir || 'store')
})

test('stock rows carry the 4.5 reader\'s fingerprint, so existing archives are not re-ingested', t => {
  const f = fixture(t)
  const icon = path.join(f.dir, 'icon.txt')
  fs.writeFileSync(icon, 'x')
  const now = Date.now() / 1000
  const row = {key: 'n-1', ts: now - 5, app: 'Vivaldi', summary: 'Hello é', body: 'Body', rawBody: '<b>Body</b>',
    appIcon: icon, image: '/nonexistent/picture.png', execArgv: JSON.stringify(['omasnap', '/nonexistent/shot.png']), urgency: 1, originalId: 4}
  fs.writeFileSync(path.join(f.source, 'history.json'), JSON.stringify([row]))
  f.out('sync')
  const archived = JSON.parse(f.read('archive.jsonl'))
  // The reader's digest: sorted, ASCII-escaped Python JSON plus each path's stat tuple.
  const expected = spawnSync('python3', ['-I', '-c', `
import hashlib, json, os, sys
row = json.loads(sys.argv[1])
digest = hashlib.sha256(json.dumps(row, ensure_ascii=True, sort_keys=True).encode())
for name in [row['appIcon'], row['image']] + json.loads(row['execArgv']):
    if not name.startswith('/'):
        continue
    try:
        info = os.stat(name)
        digest.update(str((info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)).encode())
    except OSError:
        digest.update(b'missing')
print(digest.hexdigest())`, JSON.stringify(row)], {encoding: 'utf8'}).stdout.trim()
  assert.equal(archived.stockHash, expected)
  assert.equal(archived.key, 'stock-n-1')
  assert.equal(archived.timestamp, Math.floor((now - 5) * 1000))
  assert.equal(archived.body, '<b>Body</b>')
  assert.equal(archived.file, '/nonexistent/shot.png')
  assert.equal(archived.fileAction, 'edit-screenshot')
  const text = f.read('archive.jsonl')
  f.out('sync')
  assert.equal(f.read('archive.jsonl'), text)
})

test('watch prints its events as fixed lines', async t => {
  const f = fixture(t, {NC_SOURCE: 'foamy', NC_MAX_ITEMS: '1', NC_STATE_FILE: ''})
  f.out('list')
  const now = Date.now()
  fs.writeFileSync(f.file('archive.jsonl'), [1, 2].map(i => JSON.stringify({key: `${now - 9000 + i}-${i}`, timestamp: now - 9000 + i, summary: 'x'})).join('\n') + '\n')
  const lines = [], watch = helper.spawn(['watch'], {env: f.env})
  let pending = ''
  watch.stdout.on('data', chunk => { pending += chunk; let n; while ((n = pending.indexOf('\n')) >= 0) { lines.push(pending.slice(0, n)); pending = pending.slice(n + 1) } })
  t.after(() => watch.kill())
  const until = async fn => { const end = Date.now() + 5000; while (!fn()) { assert.ok(Date.now() < end, lines.join('\n')); await new Promise(r => setTimeout(r, 25)) } }
  await until(() => lines.includes('{"event":"storeChanged"}'))
  assert.deepEqual(lines.slice(0, 2), [`{"event":"pruned","keys":["${now - 8999}-1"]}`, '{"event":"storeChanged"}'])
  lines.length = 0
  fs.writeFileSync(path.join(f.dir, 'notifications.json'), '{"dnd":true}')
  await until(() => lines.includes('{"event":"dndChanged"}'))
  fs.writeFileSync(f.file('seen'), '5')
  await until(() => lines.includes('{"event":"seenChanged"}'))
  fs.rmSync(f.store, {recursive: true, force: true})
  // close comes after stdout has ended, so the last line has been read.
  const code = await new Promise(resolve => watch.on('close', resolve))
  assert.equal(code, 1)
  assert.equal(lines.at(-1), '{"ok":false,"error":"notification source changed; reconnecting"}')
})

// The panel hands a row's revision back with a click; rows it gets from the
// watcher carry it as rows from `list` do.
test('watch prints each archived row with its revision', async t => {
  const f = fixture(t)
  const stamp = Date.now() - 1000, key = `${stamp}-3`
  fs.writeFileSync(path.join(f.source, `${key}.json`), `{"timestamp":${stamp},"app":"A","summary":"S"}`)
  const lines = [], watch = helper.spawn(['watch'], {env: f.env})
  let pending = ''
  watch.stdout.on('data', chunk => { pending += chunk; let n; while ((n = pending.indexOf('\n')) >= 0) { lines.push(pending.slice(0, n)); pending = pending.slice(n + 1) } })
  t.after(() => watch.kill())
  const until = async fn => { const end = Date.now() + 5000; while (!fn()) { assert.ok(Date.now() < end, lines.join('\n')); await new Promise(r => setTimeout(r, 25)) } }
  await until(() => lines.some(line => line.startsWith(`{"key":"${key}"`)))
  const archived = f.read('archive.jsonl').split('\n')[0]
  assert.equal(lines.find(line => line.startsWith(`{"key":"${key}"`)), archived.slice(0, -1) + ',"revision":"' + sha(archived) + '"}')
})

test('a stopped watcher finishes its step and ends with "notification watcher stopped"', async t => {
  const f = fixture(t)
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const lines = [], watch = helper.spawn(['watch'], {env: f.env})
    let pending = ''
    watch.stdout.on('data', chunk => { pending += chunk; let n; while ((n = pending.indexOf('\n')) >= 0) { lines.push(pending.slice(0, n)); pending = pending.slice(n + 1) } })
    t.after(() => watch.kill('SIGKILL'))
    const end = Date.now() + 5000
    while (!lines.includes('{"event":"storeChanged"}')) { assert.ok(Date.now() < end, lines.join('\n')); await new Promise(r => setTimeout(r, 25)) }
    const exited = new Promise(resolve => watch.on('close', code => resolve(code)))
    watch.kill(signal)
    assert.equal(await exited, 1, signal)
    assert.equal(lines.at(-1), '{"ok":false,"error":"notification watcher stopped"}', signal)
  }
})
