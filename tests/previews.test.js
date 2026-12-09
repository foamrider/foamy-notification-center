const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const helper = require("./helper.cjs")

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "notification-previews-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const store = path.join(root, "store");
  fs.mkdirSync(path.join(source, "history"), { recursive: true });
  const env = { ...process.env, NC_SRC_DIR: source, NC_SRC_HISTORY: path.join(source, "history"),
    NC_STORE: store, NC_PREVIEWS: "1" };
  let id = 0;
  return {
    root, source, store, env,
    image(name, ...args) {
      const file = path.join(root, name);
      const result = spawnSync("magick", [...args, file], { encoding: "utf8", timeout: 5000 });
      assert.equal(result.status, 0, result.stderr);
      return file;
    },
    send(file = "", fields = {}) {
      const timestamp = Date.now();
      const key = `${timestamp}-${++id}`;
      fs.writeFileSync(path.join(source, `${key}.json`), JSON.stringify({
        app: "Preview test", summary: key, timestamp, execArgv: file ? ["viewer", file] : [], ...fields,
      }));
      return key;
    },
    run(command = "sync") {
      const result = helper.spawnSync([command], { env, encoding: "utf8", timeout: 12000 });
      assert.equal(result.status, 0, result.stderr || String(result.error));
      return result;
    },
    entries() {
      return fs.readFileSync(path.join(store, "archive.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    },
    mockMagick(body) {
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "magick"), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
      env.PATH = `${bin}:${process.env.PATH}`;
    },
  };
}

test("real raster previews become bounded PNGs, including paths with spaces", t => {
  const f = fixture(t);
  for (const extension of ["png", "jpg", "gif", "webp"])
    f.send(f.image(`sample image.${extension}`, "-size", "1440x900", "xc:steelblue"));
  f.run();
  assert.equal(f.entries().length, 4);
  for (const entry of f.entries()) {
    assert.ok(entry.preview.startsWith("file://"));
    const result = spawnSync("magick", ["identify", "-format", "%m %wx%h %n", entry.preview.slice(7)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "PNG 720x450 1");
  }
});

test("unsupported, corrupt, oversized-dimension and over-5-MiB images leave text intact", t => {
  const f = fixture(t);
  const svg = path.join(f.root, "disguised.png");
  fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  const corrupt = f.image("corrupt.png", "-size", "1x1", "xc:red");
  fs.truncateSync(corrupt, 40);
  const large = f.image("wide.png", "-size", "9000x1", "xc:red");
  const bigFile = f.image("big.png", "-size", "1x1", "xc:red");
  fs.truncateSync(bigFile, 5242881);
  for (const file of [svg, corrupt, large, bigFile]) f.send(file);
  const next = f.send();
  const result = f.run();
  assert.match(result.stderr, /preview_rejected/);
  assert.equal(f.entries().length, 5);
  assert.ok(f.entries().every(row => row.preview === ""));
  assert.ok(f.entries().some(row => row.key === next));
  assert.deepEqual(fs.readdirSync(path.join(f.store, "images")), []);
});

test("a failed converter cannot leave the original or a partial preview", t => {
  const f = fixture(t);
  const image = f.image("valid.png", "-size", "1x1", "xc:red");
  f.mockMagick('output=${!#}; printf partial > "${output#PNG:}"; exit 1');
  f.send(image);
  assert.match(f.run().stderr, /preview_rejected/);
  assert.equal(f.entries()[0].preview, "");
  assert.deepEqual(fs.readdirSync(path.join(f.store, "images")), []);
});

test("missing preview tools preserve notification text without a raw fallback", t => {
  const f = fixture(t);
  const image = f.image("valid.png", "-size", "1x1", "xc:red");
  const bin = path.join(f.root, "tools");
  fs.mkdirSync(bin);
  // Keep the backend's base tools, but deliberately omit optional decoders.
  for (const tool of ["bash", "dirname", "jq", "flock", "mkdir", "chmod", "timeout", "head", "stat",
    "file", "rm", "mv", "date", "grep", "tail", "sort", "comm", "cat", "basename", "sha256sum"])
    fs.symlinkSync(`/usr/bin/${tool}`, path.join(bin, tool));
  f.env.PATH = bin;
  f.send(image);
  assert.match(f.run().stderr, /preview_rejected/);
  fs.unlinkSync(path.join(bin, "file"));
  f.send(image);
  assert.match(f.run().stderr, /preview_rejected/);
  assert.equal(f.entries().length, 2);
  assert.ok(f.entries().every(entry => entry.preview === ""));
  assert.deepEqual(fs.readdirSync(path.join(f.store, "images")), []);
});

test("a stuck converter is forcibly stopped and releases the archive lock", t => {
  const f = fixture(t);
  const image = f.image("valid.png", "-size", "1x1", "xc:red");
  // Ignore TERM to exercise the hard-kill deadline, including child processes.
  f.mockMagick('output=${!#}; printf partial > "${output#PNG:}"; trap "" TERM; sleep 30');
  f.send(image);
  const next = f.send();
  const start = Date.now();
  assert.match(f.run().stderr, /preview_rejected/);
  assert.ok(Date.now() - start < 10000, "conversion exceeded its deadline");
  assert.equal(f.entries().length, 2);
  assert.equal(f.entries()[0].preview, "");
  assert.ok(f.entries().some(row => row.key === next));
  assert.deepEqual(fs.readdirSync(path.join(f.store, "images")), []);
  f.run("seen");
});

test("the real watcher continues after rejecting an image", async t => {
  const f = fixture(t);
  const wide = f.image("wide.png", "-size", "9000x1", "xc:red");
  const initial = f.send();
  const child = helper.spawn(["watch"], { env: f.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { errors += chunk; });
  async function waitFor(check) {
    const deadline = Date.now() + 5000;
    while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(check(), `watcher did not advance: ${errors}`);
  }
  await waitFor(() => output.includes(initial));
  // Confirm registered watches before writing, without relying on a sleep.
  await waitFor(() => {
    const children = fs.readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
    return children.some(pid => {
      try {
        return fs.readdirSync(`/proc/${pid}/fd`).some(fd => {
          try { return /^inotify wd:/m.test(fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8")); } catch { return false; }
        });
      } catch { return false; }
    });
  });
  const rejected = f.send(wide, {appIcon:wide, image:wide});
  const next = f.send();
  await waitFor(() => output.includes(next));
  const row = f.entries().find(entry => entry.key === rejected);
  assert.equal(row.preview, "");
  assert.equal(row.appIcon, "");
  assert.equal(row.image, "");
  assert.match(errors, /preview_rejected/);
  assert.equal(child.exitCode, null);
});

function inspect(file, format = '%m %wx%h %n') {
  const result = spawnSync('magick', ['identify', '-format', format, file.replace(/^file:\/\//, '')], {encoding:'utf8', timeout:5000});
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function progressiveBomb(f) {
  const file = f.image('progressive.jpg', '-size', '32x32', 'xc:blue', '-interlace', 'Plane');
  const data = fs.readFileSync(file);
  const frame = data.indexOf(Buffer.from([0xff, 0xc2]));
  assert.ok(frame > 0, 'fixture must be a progressive JPEG');
  // Large declared dimensions with tiny scan data exercise coefficient allocation.
  data.writeUInt16BE(60000, frame + 5);
  data.writeUInt16BE(60000, frame + 7);
  fs.writeFileSync(file, data);
  return file;
}

test('all file-backed image slots are normalized, including valid progressive JPEG icons', t => {
  const f = fixture(t);
  for (const extension of ['png', 'jpg', 'gif', 'webp', 'bmp', 'ico']) {
    const size = extension === 'ico' ? '64x32' : '1440x900';
    const file = f.image(`icon.${extension}`, '-size', size, 'xc:steelblue', ...(extension === 'jpg' ? ['-interlace', 'Plane'] : []));
    f.send('', {appIcon:file, image:file});
  }
  f.send('', {appIcon:'org.gnome.Nautilus'});
  f.run();
  for (const row of f.entries().filter(row => row.appIcon.startsWith('file://'))) {
    for (const slot of ['appIcon', 'image']) {
      assert.match(row[slot], /\.png$/);
      assert.match(inspect(row[slot]), /^PNG (720x450|64x32) 1$/);
    }
  }
  assert.equal(f.entries().filter(row => row.appIcon.startsWith('file://')).length, 6);
  assert.equal(f.entries().at(-1).appIcon, 'org.gnome.Nautilus');
});

test('transparent icons and self-contained SVG icons keep their pixels', t => {
  const f = fixture(t);
  const png = f.image('alpha.png', '-size', '32x32', 'xc:none', '-fill', '#00ff0080', '-draw', 'rectangle 0,0 15,15');
  const svg = path.join(f.root, 'icon.svg');
  fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="16" height="16" fill="#00ff00" fill-opacity="0.5"/></svg>');
  f.send('', {appIcon:png});f.send('', {appIcon:svg});f.run();
  for (const row of f.entries()) {
    assert.equal(inspect(row.appIcon), 'PNG 32x32 1');
    assert.equal(inspect(row.appIcon, '%[fx:p{31,31}.a]'), '0');
    assert.ok(Math.abs(Number(inspect(row.appIcon, '%[fx:p{0,0}.a]')) - 0.5) < 0.01);
  }
});

test('SVG icons cannot include neighbouring or absolute external files', t => {
  const f = fixture(t);
  const secret = f.image('private.png', '-size', '32x32', 'xc:red');
  for (const href of ['private.png', `file://${secret}`, secret]) {
    const svg = path.join(f.root, 'linked.svg');
    fs.writeFileSync(svg, `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="32" height="32"><rect width="32" height="32" fill="blue"/><image xlink:href="${href}" width="32" height="32"/></svg>`);
    f.send('', {appIcon:svg});f.run();
    const icon = f.entries().at(-1).appIcon;
    assert.ok(icon, 'normal SVG content should still render');
    assert.equal(inspect(icon, '%[fx:p{0,0}.r] %[fx:p{0,0}.b]'), '0 1');
  }
});

test('progressive JPEG bombs and corrupt icons are rejected without losing notification text', t => {
  const f = fixture(t);
  const bomb = progressiveBomb(f);
  const corrupt = f.image('bad.png', '-size', '1x1', 'xc:red');fs.truncateSync(corrupt, 40);
  for (const file of [bomb, corrupt]) f.send('', {appIcon:file, image:file});
  f.send('', {appIcon:'safe-theme-icon'});
  const start = Date.now(), result = f.run();
  assert.ok(Date.now() - start < 10000);
  assert.match(result.stderr, /appIcon_rejected/);
  assert.match(result.stderr, /image_rejected/);
  assert.equal(f.entries().length, 3);
  for (const row of f.entries().slice(0,2)) {assert.equal(row.appIcon,'');assert.equal(row.image,'');assert.ok(row.summary);}
  assert.deepEqual(fs.readdirSync(path.join(f.store,'images')), []);
});

test('first list migrates retained legacy images before exposing them, without their sources', t => {
  const f = fixture(t);
  f.run('list');
  const timestamp = Date.now(), key = `${timestamp}-41`;
  const original = f.image('old-icon.jpg', '-size', '1200x900', 'xc:green', '-interlace', 'Plane');
  const legacy = path.join(f.store, 'images', `${key}-appIcon`);
  fs.copyFileSync(original, legacy);fs.unlinkSync(original);
  const row = {key,timestamp,app:'Old app',summary:'Retained notification',appIcon:`file://${legacy}`,image:`file://${legacy}`,preview:'',file:'/tmp/original-picture.jpg',sourceHash:'old',assetsHash:'old'};
  fs.writeFileSync(path.join(f.store, 'archive.jsonl'), JSON.stringify(row)+'\n');
  const result = JSON.parse(f.run('list').stdout)[0];
  assert.equal(result.summary, row.summary);assert.equal(result.file,row.file);
  for (const slot of ['appIcon','image']) assert.equal(inspect(result[slot]),'PNG 720x540 1');
  assert.equal(result.imageFormat,1);assert.equal(fs.existsSync(legacy),false);
  const before=fs.statSync(result.appIcon.slice(7),{bigint:true}).mtimeNs;
  f.run('list');f.run();assert.equal(fs.statSync(result.appIcon.slice(7),{bigint:true}).mtimeNs,before);
});

test('legacy rejected images and provider URLs never escape through list', t => {
  const f = fixture(t);f.run('list');
  const bomb=progressiveBomb(f),timestamp=Date.now();
  const rows=[{key:`${timestamp}-1`,timestamp,summary:'Bomb',appIcon:`file://${bomb}`},
    {key:`${timestamp}-2`,timestamp,summary:'Provider',appIcon:'image://icon//tmp/raw.jpg',image:'image://pixmap/1'}];
  fs.writeFileSync(path.join(f.store,'archive.jsonl'),rows.map(JSON.stringify).join('\n')+'\n');
  const result=JSON.parse(f.run('list').stdout);
  assert.equal(result.length,2);
  assert.ok(result.every(row=>row.appIcon==='' && row.image===''));
  assert.ok(fs.existsSync(bomb), 'migration must not delete sender files');
});

test('decoder memory allocations outside its pixel cache remain bounded for app icons', t => {
  const f=fixture(t), image=f.image('valid.png','-size','1x1','xc:red');
  // A worker allocation bypasses ImageMagick settings but must hit RLIMIT_AS.
  f.mockMagick("exec /usr/bin/python3 -c 'x = bytearray(600 * 1024 * 1024)' ");
  f.send('',{appIcon:image});
  const result=f.run();
  assert.match(result.stderr,/appIcon_rejected/);
  assert.equal(f.entries()[0].appIcon,'');
  assert.deepEqual(fs.readdirSync(path.join(f.store,'images')),[]);
});

test('concurrent first loads migrate once and retain valid images after source cleanup', async t => {
  const f=fixture(t);f.run('list');
  const timestamp=Date.now(),key=`${timestamp}-44`;
  const image=f.image('legacy.jpg','-size','128x64','xc:red','-interlace','Plane');
  fs.writeFileSync(path.join(f.store,'archive.jsonl'),JSON.stringify({key,timestamp,summary:'Keep',appIcon:image})+'\n');
  function list() {
    return new Promise((resolve,reject)=>{
      const child=helper.spawn(['list'],{env:f.env});let output='',errors='';
      child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>errors+=data);
      child.on('error',reject);child.on('exit',code=>{if(code!==0)reject(new Error(errors));else resolve(JSON.parse(output));});
    });
  }
  const [a,b]=await Promise.all([list(),list()]);assert.deepEqual(a,b);
  assert.equal(inspect(a[0].appIcon),'PNG 128x64 1');
  assert.equal(f.entries().length,1);
});

// The click flow end to end: real ingest, the real `list` reply, Service.qml's
// fallback after an unavailable live action and the real opener and helper
// with stub programs on PATH (an installed viewer or editor never starts).
test('ingest records the digest of an accepted original; a click opens it only while unchanged, else the copy, never a rejected picture', t => {
  const { focusService } = require('./qml-process.cjs');
  const sha = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const f = fixture(t);
  const shot = f.image('shot with spaces.png', '-size', '1440x900', 'xc:steelblue');
  const changed = f.image('changed shot.png', '-size', '1440x900', 'xc:orange');
  const digests = { shot: sha(shot), changed: sha(changed) };
  // A file the sender names with a picture extension that ingest rejects.
  const disguised = path.join(f.root, 'disguised.png');
  fs.writeFileSync(disguised, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  const unchanged = f.send('', { execArgv: ['omasnap', require('node:url').pathToFileURL(shot).href] });
  const viewed = f.send(shot);
  const replaced = f.send('', { execArgv: ['omasnap', changed] });
  const rejected = [f.send(disguised), f.send('', { execArgv: undefined, exec: `viewer ${disguised}` }),
    f.send('', { execArgv: ['omasnap', disguised] })];
  f.run();
  // The sender replaces one file after ingest with another valid picture.
  fs.copyFileSync(shot, changed);
  const rows = new Map(JSON.parse(f.run('list').stdout).map(row => [row.key, row]));
  assert.equal(rows.size, 6);
  for (const key of [unchanged, viewed]) assert.equal(rows.get(key).fileDigest, digests.shot);
  assert.equal(rows.get(replaced).fileDigest, digests.changed);
  // A valid picture with pictures off: no copy is accepted, so none opens.
  const off = fixture(t);
  off.env.NC_PREVIEWS = '0';
  const valid = off.image('valid.png', '-size', '16x16', 'xc:red'), unconverted = off.send(valid);
  off.run();
  rows.set(unconverted, JSON.parse(off.run('list').stdout)[0]);
  rejected.push(unconverted);

  const bin = path.join(f.root, 'opener-bin'), marker = path.join(f.root, 'opened');
  fs.mkdirSync(bin);
  for (const name of ['timeout', 'bash', 'setsid', 'sleep', 'jq', 'file', 'magick']) fs.symlinkSync(`/usr/bin/${name}`, path.join(bin, name));
  for (const name of ['omasnap', 'xdg-open'])
    fs.writeFileSync(path.join(bin, name), `#!/bin/bash\nprintf '%s\\n%s' ${name} "$1" > "$MARKER"\n`, { mode: 0o755 });
  const plugin = helper.picturePlugin(f.root);
  function click(row) {
    const state = focusService();
    state.pluginDir = plugin;
    state.focusNotification(row);
    if (state.rowAction?.phase === 'probing') {
      state.focusProc.running = false;
      state.finishFocus(0, 0, 'unavailable');
    }
    return Array.from(state.focusProc.command);
  }
  function opened(key) {
    const command = click(rows.get(key));
    assert.deepEqual(command.slice(4, 5), [path.join(plugin, 'bin/open-notification-image')]);
    fs.rmSync(marker, { force: true });
    const result = spawnSync(command[0], command.slice(1), { env: { ...f.env, PATH: bin, MARKER: marker }, encoding: 'utf8', timeout: 8000 });
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(marker, 'utf8');
  }

  for (const key of rejected) {
    const row = rows.get(key);
    assert.notEqual(row.file, '', `${key}: the sender path should be archived`);
    assert.equal(row.preview, '');
    assert.equal(Object.hasOwn(row, 'fileDigest'), false, `${key} has a digest without an accepted preview`);
    const command = click(row);
    if (row.fileAction === 'edit-screenshot') {
      const refused = spawnSync(command[0], command.slice(1), { env: { ...f.env, PATH: bin, MARKER: marker }, encoding: 'utf8' });
      assert.equal(refused.status, 4);
    } else {
      assert.ok(command[4].endsWith('/bin/focus-notification-app'), `${key} opened ${command.join(' ')}`);
    }
  }
  // Full size, and editable, while the original is the accepted file.
  assert.equal(rows.get(unchanged).fileAction, 'edit-screenshot');
  for (const [key, program, directory] of [[unchanged, 'omasnap', 'opened-images'], [viewed, 'xdg-open', 'viewed-images']]) {
    const [launched, input] = opened(key).split('\n');
    assert.equal(launched, program);
    assert.ok(input.startsWith(path.join(f.store, directory) + '/'));
    assert.equal(inspect(input), 'PNG 1440x900 1');
    assert.notEqual(sha(input), digests.shot, 'the program got sender bytes');
    assert.equal(fs.statSync(input).mode & 0o077, 0);
  }
  // Changed after ingest: the accepted copy, only viewed.
  const copy = path.join(f.store, 'images', `${replaced}-preview.png`);
  assert.equal(rows.get(replaced).preview, `file://${copy}`);
  const [launched, input] = opened(replaced).split('\n');
  assert.equal(launched, 'xdg-open');
  assert.notEqual(input, copy);
  assert.equal(sha(input), sha(copy));
  assert.equal(inspect(copy), 'PNG 720x450 1');
});

// A sender may name its file through a link to a place that names another
// file in each process (/proc/self/cwd). The click opens the canonical path
// of the file the helper hashed, so an editor working in another directory
// still gets the accepted file.
test('a sender path relative to its process yields a stable private editor input', t => {
  const Model = require('./qml-process.cjs').loadJs('Model.js');
  const sha = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const f = fixture(t);
  const work = path.join(f.root, 'work');
  fs.mkdirSync(path.join(work, 'pics'), { recursive: true });
  const shot = f.image('work/pics/shot.png', '-size', '64x64', 'xc:steelblue');
  fs.symlinkSync('/proc/self/cwd', path.join(f.root, 'cwd link'));
  const named = path.join(f.root, 'cwd link', 'pics', 'shot.png');
  const key = f.send('', { execArgv: ['omasnap', named] });
  // Ingest and the click run in `work`, where the name leads to the shot.
  const synced = helper.spawnSync(['sync'], { env: f.env, cwd: work, encoding: 'utf8', timeout: 12000 });
  assert.equal(synced.status, 0, synced.stderr);
  const listed = helper.spawnSync(['list'], { env: f.env, cwd: work, encoding: 'utf8' });
  const row = JSON.parse(listed.stdout).find(row => row.key === key);
  assert.equal(row.file, named);
  assert.equal(row.fileDigest, sha(shot));
  assert.equal(row.fileAction, 'edit-screenshot');
  // The stub editor works in another directory, as an editor may.
  const bin = path.join(f.root, 'opener-bin'), marker = path.join(f.root, 'opened');
  fs.mkdirSync(bin);
  for (const name of ['setsid', 'sleep', 'jq', 'file', 'magick']) fs.symlinkSync(`/usr/bin/${name}`, path.join(bin, name));
  fs.writeFileSync(path.join(bin, 'omasnap'), '#!/bin/bash\ncd / || exit 1\nif /usr/bin/cmp -s -- "$1" "$ACCEPTED"; then same=accepted; else same=other; fi\n' +
    'printf "%s\\n%s" "$1" "$same" > "$MARKER"\n', { mode: 0o755 });
  const command = Model.fileCommand(row);
  assert.deepEqual(command, ['edit-screenshot', key, row.revision]);
  const opened = spawnSync('/usr/bin/bash', [path.join(helper.picturePlugin(f.root), 'bin/open-notification-image'), ...command],
    { cwd: work, env: { ...f.env, PATH: bin, MARKER: marker, ACCEPTED: shot }, encoding: 'utf8', timeout: 8000 });
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(opened.stdout, `original ${row.revision}\n`);
  const [input, comparison] = fs.readFileSync(marker, 'utf8').split('\n');
  assert.equal(comparison, 'other');
  assert.ok(input.startsWith(path.join(f.store, 'opened-images') + '/'));
  assert.equal(inspect(input), 'PNG 64x64 1');
});

test('backfill records the digest of the bytes it converts for an old row, and none when it converts nothing', t => {
  const f = fixture(t);
  f.run('list');
  const shot = f.image('old shot.png', '-size', '64x64', 'xc:green');
  const timestamp = Date.now(), keys = [`${timestamp}-1`, `${timestamp}-2`];
  // Old armed rows: one names a picture, one a file that is not one.
  const notes = path.join(f.root, 'notes.png');
  fs.writeFileSync(notes, 'not a picture');
  fs.writeFileSync(path.join(f.store, 'archive.jsonl'), [
    { key: keys[0], timestamp, execArgv: ['viewer', shot] },
    { key: keys[1], timestamp, execArgv: ['viewer', notes] },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  f.run('backfill');
  const rows = new Map(f.entries().map(row => [row.key, row]));
  const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(shot)).digest('hex');
  assert.equal(rows.get(keys[0]).fileDigest, digest);
  assert.ok(rows.get(keys[0]).preview.endsWith(`/images/${keys[0]}-preview.png`));
  assert.equal(rows.get(keys[1]).preview, '');
  assert.equal(Object.hasOwn(rows.get(keys[1]), 'fileDigest'), false);
});

// The row's digest always describes the bytes its current copy was made from.
test('an update keeps the digest with a kept copy and takes the new one with a new copy', t => {
  const sha = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const resend = (f, key, summary) => {
    const file = path.join(f.source, `${key}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), summary }));
  };
  const row = (f, key) => f.entries().find(entry => entry.key === key);

  // A text-only update reuses the copy and its digest.
  const f = fixture(t);
  const shot = f.image('shot.png', '-size', '64x64', 'xc:steelblue'), digest = sha(shot);
  const textOnly = f.send(shot), cleanedUp = f.send(f.image('cleaned.png', '-size', '64x64', 'xc:green'));
  const cleanedDigest = sha(path.join(f.root, 'cleaned.png'));
  f.run();
  resend(f, textOnly, 'Updated text');
  // The sender removed its file, then updated the text: the copy and its digest stay.
  fs.rmSync(path.join(f.root, 'cleaned.png'));
  resend(f, cleanedUp, 'Updated after cleanup');
  f.run();
  assert.equal(row(f, textOnly).summary, 'Updated text');
  assert.equal(row(f, textOnly).fileDigest, digest);
  assert.equal(row(f, cleanedUp).summary, 'Updated after cleanup');
  assert.equal(row(f, cleanedUp).fileDigest, cleanedDigest);
  assert.ok(row(f, cleanedUp).preview.endsWith(`/images/${cleanedUp}-preview.png`));

  // The sender changes its file, and removes it while the new copy is made:
  // the row has the new copy, so it takes the new digest, not the old one.
  const g = fixture(t);
  const picture = g.image('picture.png', '-size', '64x64', 'xc:steelblue');
  const replacement = g.image('replacement.png', '-size', '64x64', 'xc:orange');
  const key = g.send(picture);
  g.run();
  assert.equal(row(g, key).fileDigest, sha(picture));
  fs.copyFileSync(replacement, picture);
  const converted = g.image('converted.png', '-size', '8x8', 'xc:orange');
  g.mockMagick(`output=\${!#}; cp '${converted}' "\${output#PNG:}"; rm -f '${picture}'`);
  g.run();
  assert.equal(fs.existsSync(picture), false);
  assert.equal(inspect(row(g, key).preview), 'PNG 8x8 1');
  assert.equal(row(g, key).fileDigest, sha(replacement));
});

test('Omasnap Open and Edit use the accepted revision after the notification expires', t => {
  const f = fixture(t);
  const file = f.image('capture.png', '-size', '1024x800', 'xc:orange');
  const open = ['xdg-open', file];
  const edit = ['omasnap', '--recent', '0123456789abcdef'.repeat(2), file];
  const key = f.send('', { execArgv: JSON.stringify(open), execActions: JSON.stringify([
    { label: 'Åpne', argv: open }, { label: 'Rediger', argv: edit },
  ]) });
  f.run();
  const row = JSON.parse(f.run('list').stdout).find(item => item.key === key);
  assert.equal(row.fileAction, 'screenshot-buttons');
  const run = intent => {
    const r = helper.spawnSync(['picture', key, row.revision, intent], { env: f.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  const full = run('view-image');
  assert.notEqual(full.file, file);
  assert.equal(full.copy, false);
  assert.equal(inspect(full.file), 'PNG 1024x800 1');
  fs.unlinkSync(file);
  const fallback = run('edit-screenshot');
  assert.equal(fallback.copy, true);
  assert.equal(fallback.edit, false);
  assert.equal(inspect(fallback.file), 'PNG 720x563 1');
  const cached = row.preview.slice(7);
  const newer = f.image('replacement.png', '-size', '24x16', 'xc:black');
  fs.copyFileSync(newer, cached);
  assert.equal(run('edit-screenshot').file, '', 'a replacement preview belongs to a different revision');
  fs.unlinkSync(cached);
  assert.equal(run('edit-screenshot').file, '');
});

test('viewing keeps recent snapshots, evicts an unchanged older PNG and leaves editor inputs alone', t => {
  const f = fixture(t);
  const keys = [];
  for (let i = 0; i < 17; i++) {
    const file = f.image('image-' + i + '.png', '-size', '2x2', 'xc:rgb(' + i + ',20,30)');
    keys.push(f.send('', { execArgv: ['omasnap', file] }));
  }
  f.run();
  const rows = new Map(JSON.parse(f.run('list').stdout).map(row => [row.key, row]));
  function picture(index, intent) {
    const key = keys[index];
    return helper.spawnSync(['picture', key, rows.get(key).revision, intent], { env: f.env, encoding: 'utf8' });
  }
  const view = [];
  for (let i = 0; i < 16; i++) {
    const r = picture(i, 'view-image');
    assert.equal(r.status, 0, r.stderr);
    view.push(JSON.parse(r.stdout).file);
  }
  const edit = picture(0, 'edit-screenshot');
  assert.equal(edit.status, 0, edit.stdout);
  const input = JSON.parse(edit.stdout).file;
  assert.notEqual(input, view[0]);
  const next = picture(16, 'view-image');
  assert.equal(next.status, 1, 'a burst of clicks evicted a file still being opened');
  assert.equal(JSON.parse(next.stdout).error, 'image cache is full');
  fs.utimesSync(view[0], 0, 0);
  assert.equal(picture(16, 'view-image').status, 0);
  assert.equal(fs.existsSync(view[0]), false);
  for (const recent of view.slice(1)) assert.ok(fs.existsSync(recent));
  assert.ok(fs.existsSync(input));
});

test('a matching original that cannot be decoded gives a distinct preview result', t => {
  const f = fixture(t);
  const file = f.image('photo.jpg', '-size', '240x160', 'xc:steelblue');
  const key = f.send(file);
  f.run();
  const [row] = JSON.parse(f.run('list').stdout);
  f.mockMagick('exit 1');
  function picture() {
    const result = helper.spawnSync(['picture', key, row.revision, 'view-image'], {env: f.env, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  assert.equal(picture().fullSizeUnavailable, true);
  fs.unlinkSync(file);
  const missing = picture();
  assert.equal(missing.copy, true);
  assert.equal(missing.fullSizeUnavailable, undefined);
});

for (const [width, alpha] of [[3840, false], [3840, true], [5120, true]]) {
  const height = 2160, channels = alpha ? 'RGBA' : 'RGB';
  test(`explicit Open and Edit retain every pixel in a ${width}×${height} ${channels} screenshot`, t => {
    const f = fixture(t);
    const file = f.image('screenshot.png', '-size', `${width}x${height}`,
      alpha ? 'xc:#14325980' : 'xc:#143259', '-fill', '#ab5703',
      '-draw', `rectangle 17,23 ${width - 1},${height - 1}`, '-depth', '8',
      '-set', 'comment', 'sender-only private metadata', '-define', 'png:color-type=' + (alpha ? 6 : 2));
    const key = f.send('', { execArgv: ['omasnap', file] });
    f.run();
    const row = JSON.parse(f.run('list').stdout).find(item => item.key === key);
    const sha = require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    assert.equal(row.fileDigest, sha, 'ingest must accept and hash the original');
    assert.equal(inspect(row.preview.slice(7)), `PNG 720x${Math.round(height * 720 / width)} 1`);
    const pixelFormat = '%# %[pixel:p{0,0}] %[pixel:p{17,23}]';
    const expected = inspect(file, pixelFormat);
    assert.match(expected, /^[0-9a-f]{64} /, 'the fixture must have a decoded pixel signature');
    for (const [intent, directory, edit] of [
      ['view-image', 'viewed-images', false], ['edit-screenshot', 'opened-images', true],
    ]) {
      const result = helper.spawnSync(['picture', key, row.revision, intent], { env: f.env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const picture = JSON.parse(result.stdout);
      assert.equal(picture.copy, false, `${intent} fell back to the preview`);
      assert.equal(picture.edit, edit);
      assert.ok(picture.file.startsWith(path.join(f.store, directory) + '/'));
      assert.equal(fs.statSync(picture.file).mode & 0o077, 0);
      assert.equal(inspect(picture.file), `PNG ${width}x${height} 1`);
      assert.equal(inspect(picture.file, pixelFormat), expected, `${intent} changed the source pixels or opacity`);
      assert.equal(inspect(picture.file, '%c%[png:tIME]'), '', `${intent} exported a comment or timestamp`);
    }
  });
}
