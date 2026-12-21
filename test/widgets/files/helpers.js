'use strict';
// Node helpers for the File Manager shell harness. The harness must run in Alpine's builder image, which has node but
// no python3, so fixtures, byte-level checks and the write subprocess cases live here.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const cmd = process.argv[2];
const arg = (n) => process.argv[n];

function fail(msg) {
  console.error(`FAIL ${msg}`);
  process.exit(1);
}

function writeRaw(dir, name, data) {
  fs.writeFileSync(Buffer.concat([Buffer.from(dir), Buffer.from('/'), Buffer.from(name)]), data);
}

function octal(buf, off, len, value) {
  buf.write(`${value.toString(8).padStart(len - 1, '0')}\0`, off, len, 'ascii');
}

function tarHeader(name, size) {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100, 'utf8');
  octal(b, 100, 8, 0o644);
  octal(b, 108, 8, 0);
  octal(b, 116, 8, 0);
  octal(b, 124, 8, size);
  octal(b, 136, 8, 0);
  b.write('        ', 148, 8, 'ascii');
  b[156] = 0x30; // regular file
  b.write('ustar\0', 257, 6, 'ascii');
  b.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return b;
}

function writeTar(file, name, data) {
  const pad = (512 - (data.length % 512)) % 512;
  fs.writeFileSync(file, Buffer.concat([tarHeader(name, data.length), data, Buffer.alloc(pad), Buffer.alloc(1024)]));
}

function readJson(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(line => !line.startsWith('DONE ')).join('\n');
    return JSON.parse(text);
  } catch (err) { fail(`cannot read ${file}: ${err.message}`); }
}

function fixtures(root) {
  fs.mkdirSync(root, { recursive: true });
  const names = [
    Buffer.from('$(touch PWNED)'), Buffer.from('`touch PWNED2`'), Buffer.from('semi;colon'),
    Buffer.from('-leading'), Buffer.from('space name'), Buffer.from('new\nline'), Buffer.from("'single'"),
    Buffer.from('"double"'), Buffer.from('unicode-é'), Buffer.from('back\\slash'), Buffer.from('star*'),
  ];
  for (const name of names) writeRaw(root, name, Buffer.from('x'));
  writeRaw(root, Buffer.from([0x62, 0x61, 0x64, 0x2d, 0xff]), Buffer.from('y')); // bad-\xff
  fs.mkdirSync(path.join(root, 'sub'));
  writeTar(path.join(root, 'evil.tar'), '../escaped', Buffer.from('x'));
  fs.writeFileSync(path.join(root, 'nul.bin'), Buffer.from([0x61, 0x00, 0x62]));
  fs.writeFileSync(path.join(root, 'empty'), '');
  const fifo = path.join(root, 'fifo');
  try { fs.unlinkSync(fifo); } catch { /* first run */ }
  const mk = spawnSync('mkfifo', [fifo]);
  if (mk.status !== 0) fail('mkfifo is needed for the fixture');
  const sock = path.join(root, 'socket');
  try { fs.unlinkSync(sock); } catch { /* first run */ }
  const sr = spawnSync(process.execPath, ['-e', "const n=require('net');const s=n.createServer();s.listen(process.argv[1],()=>setTimeout(()=>process.exit(0),20))", sock]);
  if (sr.status !== 0) fail('could not create the socket fixture');
}

function checkReadNul(file) {
  const d = readJson(file);
  if (d.binary !== true) fail(`read did not report NUL as binary: ${JSON.stringify(d)}`);
  if (typeof d.sha256 !== 'string' || d.sha256.length !== 64) fail(`read did not return a SHA-256: ${JSON.stringify(d)}`);
}

function checkOk(files) {
  for (const file of files) {
    const d = readJson(file);
    if (d.ok !== true) fail(`${file}: ${JSON.stringify(d)}`);
  }
}

function checkBootListing(file, blocked, allowed) {
  const d = readJson(file);
  if (d.boot !== true || d.read_only !== true) fail('boot listing flags');
  const by = Object.fromEntries(d.items.map(i => [i.name, i]));
  for (const name of blocked.split(',').filter(Boolean)) if (!by[name] || by[name].blocked !== true) fail(`boot listing did not mark ${name} blocked`);
  for (const name of allowed.split(',').filter(Boolean)) if (!by[name] || by[name].blocked) fail(`boot listing wrongly blocked ${name}`);
}

function checkBootRead(file, truncated) {
  const d = readJson(file);
  if (d.boot !== true || d.read_only !== true) fail('boot read flags');
  if (truncated === 'truncated' && d.truncated !== true) fail('boot read was not truncated');
  if (d.binary) fail('boot read marked a text file binary');
  if (!d.content) fail('boot read content');
  if (truncated !== 'truncated' && !d.content.includes('go')) fail('boot read content');
}

function checkCapabilities(file) {
  const d = readJson(file);
  if (d.ok !== true) fail(`${file}: ${JSON.stringify(d)}`);
  const shell = (process.env.SH || 'sh').trim().split(/\s+/);
  for (const name of ['zip', 'tar', 'gzip', 'unzip']) {
    if (typeof d[name] !== 'boolean') fail(`${file}: ${name} is not a boolean`);
    const found = spawnSync(shell[0], [...shell.slice(1), '-c', `command -v ${name} >/dev/null 2>&1`]).status === 0;
    if (d[name] !== found) fail(`${file}: ${name} is ${d[name]}, command -v says ${found}`);
  }
}

function checkSearch(file, mode) {
  const d = readJson(file);
  if (!Array.isArray(d.items)) fail(`${file}: no items array`);
  if (mode === 'empty') {
    if (d.items.length !== 0) fail(`${file}: expected no items, got ${JSON.stringify(d.items)}`);
    return;
  }
  if (!d.items.length) fail(`${file}: expected matching items`);
  const want = mode === 'dir' ? 'dir' : 'file';
  for (const i of d.items) {
    if (i.kind !== want) fail(`${file}: expected only ${want}s, got ${JSON.stringify(i)}`);
    if (!i.invalid && (typeof i.path !== 'string' || !i.path.startsWith('/'))) fail(`${file}: search item has no absolute path: ${JSON.stringify(i)}`);
  }
}

function perfFixtures(dir, count) {
  fs.mkdirSync(dir, { recursive: true });
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1) fail('perf fixture count must be a positive number');
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, `f${i}`), '');
}

function countItems(file, expected) {
  const d = readJson(file);
  if (!Array.isArray(d.items)) fail(`${file}: no items array`);
  if (d.items.length !== Number(expected)) fail(`${file}: expected ${expected} items, got ${d.items.length}`);
}

function checkTruncated(file, expectedTotal) {
  const d = readJson(file);
  if (!Array.isArray(d.items)) fail(`${file}: no items array`);
  if (d.truncated !== true) fail(`${file}: expected truncated:true`);
  if (Number(d.total) !== Number(expectedTotal)) fail(`${file}: expected total ${expectedTotal}, got ${d.total}`);
  if (d.items.length >= Number(expectedTotal)) fail(`${file}: expected fewer than ${expectedTotal} items, got ${d.items.length}`);
}

function checkTruncatedNoTotal(file, maxItems) {
  const d = readJson(file);
  if (!Array.isArray(d.items)) fail(`${file}: no items array`);
  if (d.truncated !== true) fail(`${file}: expected truncated:true`);
  if (d.items.length >= Number(maxItems)) fail(`${file}: expected fewer than ${maxItems} items, got ${d.items.length}`);
}

/** Print the result's `touched` paths, one base64 line each, for the apply script's parameter. */
function touched(file) {
  const body = readJson(file);
  const list = Array.isArray(body.touched) ? body.touched : [];
  for (const p of list) process.stdout.write(`${Buffer.from(String(p), 'utf8').toString('base64')}\n`);
}

/** Compare a few fields of an apply_ownership result. */
function checkApply(file, expected) {
  const body = readJson(file);
  const want = JSON.parse(expected);
  for (const [key, value] of Object.entries(want)) {
    if (String(body[key]) !== String(value)) fail(`${path.basename(file)}: ${key}=${JSON.stringify(body[key])}, wanted ${JSON.stringify(value)}`);
  }
}

/** Check that result fields have the expected JSON types. `warning`/`nowarning` check the warning text itself. */
function checkResult(file, spec) {
  const d = readJson(file);
  for (const [key, type] of Object.entries(JSON.parse(spec))) {
    const v = d[key];
    let good;
    switch (type) {
      case 'number': good = typeof v === 'number' && Number.isFinite(v); break;
      case 'string': good = typeof v === 'string'; break;
      case 'array': good = Array.isArray(v); break;
      case 'boolean': good = typeof v === 'boolean'; break;
      case 'true': good = v === true; break;
      case 'false': good = v === false; break;
      case 'warning': good = typeof d.warning === 'string' && d.warning.length > 0; break;
      case 'nowarning': good = !d.warning; break;
      default: good = false;
    }
    if (!good) fail(`${file}: ${key} is ${JSON.stringify(v)}, wanted ${type}`);
  }
}

function checkKinds(file) {
  const d = readJson(file);
  const by = Object.fromEntries((d.items || []).map((x) => [x.name, x.kind]));
  if (by.empty !== 'file') fail(`empty regular file was classified ${by.empty}`);
  if (by.fifo !== 'other') fail(`FIFO was classified ${by.fifo}`);
  if (by.socket !== 'other') fail(`socket was classified ${by.socket}`);
}

/** Decode the base64 rel the transfer scripts use; `-` is the base folder itself. */
function relOf(value) {
  if (value === '-') return '';
  return Buffer.from(String(value), 'base64').toString('utf8');
}

/** Check a tree manifest: its root, every rel/kind, the file/byte totals and the truncated flag. */
function checkTree(file, root, expected) {
  const d = readJson(file);
  if (d.root !== root) fail(`tree root is ${JSON.stringify(d.root)}, wanted ${JSON.stringify(root)}`);
  const want = JSON.parse(expected);
  const by = Object.fromEntries(d.entries.map(e => [relOf(e.rel_b64), e.kind]));
  for (const [rel, kind] of Object.entries(want)) {
    if (by[rel] !== kind) fail(`tree entry ${JSON.stringify(rel)} is ${JSON.stringify(by[rel])}, wanted ${kind}`);
  }
  if (Object.keys(by).length !== Object.keys(want).length) fail(`tree has ${Object.keys(by).length} entries, wanted ${Object.keys(want).length}: ${JSON.stringify(by)}`);
  const files = d.entries.filter(e => e.kind === 'file');
  if (d.files !== files.length) fail(`tree files is ${d.files}, counted ${files.length}`);
  const bytes = files.reduce((sum, e) => sum + e.size, 0);
  if (d.bytes !== bytes) fail(`tree bytes is ${d.bytes}, counted ${bytes}`);
  if (d.truncated === true) fail('tree was unexpectedly truncated');
}

function checkTreeUnreadable(file, rel) {
  const d = readJson(file);
  const entry = d.entries.find(e => relOf(e.rel_b64) === rel);
  if (!entry) fail(`tree has no entry ${JSON.stringify(rel)}`);
  if (entry.unreadable !== true) fail(`tree entry ${JSON.stringify(rel)} is not marked unreadable`);
}

function checkTreeTruncated(file, moreThan) {
  const d = readJson(file);
  if (d.truncated !== true) fail('tree was not truncated');
  if (d.entries.length >= Number(moreThan)) fail(`tree kept ${d.entries.length} entries, wanted fewer than ${moreThan}`);
}

/** Check a hash result against the file itself. */
function checkHash(file, target) {
  const d = readJson(file);
  if (d.ok !== true) fail(`hash result: ${JSON.stringify(d)}`);
  const data = fs.readFileSync(target);
  const sha = crypto.createHash('sha256').update(data).digest('hex');
  if (d.size !== data.length) fail(`hash size is ${d.size}, wanted ${data.length}`);
  if (d.sha256 !== sha) fail(`hash sha256 is ${d.sha256}, wanted ${sha}`);
  if (typeof d.modified !== 'number' || !Number.isFinite(d.modified)) fail(`hash modified is ${JSON.stringify(d.modified)}`);
}

/** Print `<rel_b64>\t<size>\t<mtime>` for each file, relative to the base. */
function refs(base, files) {
  for (const file of files) {
    const rel = path.relative(base, file).split(path.sep).join('/');
    const st = fs.lstatSync(file);
    // A link, a folder or a special file is rejected by its kind before the hash is used; do not follow or block on it.
    const sha = st.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : '';
    process.stdout.write(`${Buffer.from(rel, 'utf8').toString('base64')}\t${st.size}\t${Math.floor(st.mtimeMs / 1000)}\t${sha}\n`);
  }
}

/** Print one rel per line for each folder, relative to the base; the base itself is `-`. */
function dirRefs(base, dirs) {
  for (const dir of dirs) {
    const rel = path.relative(base, dir).split(path.sep).join('/');
    process.stdout.write(`${rel === '' ? '-' : Buffer.from(rel, 'utf8').toString('base64')}\n`);
  }
}

function b64(value) {
  process.stdout.write(Buffer.from(String(value), 'utf8').toString('base64'));
}

/** Check a set_mtime result: the JSON says what it set, and the file really has that time. */
function checkMtime(file, target, want) {
  const d = readJson(file);
  if (d.ok !== true) fail(`set_mtime result: ${JSON.stringify(d)}`);
  if (d.path !== target) fail(`set_mtime path ${JSON.stringify(d.path)}, wanted ${JSON.stringify(target)}`);
  if (Number(d.modified) !== Number(want)) fail(`set_mtime modified ${d.modified}, wanted ${want}`);
  const got = Math.floor(fs.lstatSync(target).mtimeMs / 1000);
  if (got !== Number(want)) fail(`set_mtime left ${target} at ${got}, wanted ${want}`);
}

/** The modified time of one file, in epoch seconds. */
function mtimeOf(target) {
  process.stdout.write(String(Math.floor(fs.lstatSync(target).mtimeMs / 1000)));
}

function touchMtime(file, deltaSec) {
  const st = fs.lstatSync(file);
  const t = Math.floor(st.mtimeMs / 1000) + Number(deltaSec);
  fs.utimesSync(file, t, t);
}

/** Compare a delete_verified result with the expected rel lists (deleted) and [rel, reason] lists. */
function checkDeleteResult(file, deletedJson, skippedJson, failedJson) {
  const d = readJson(file);
  if (d.ok !== true) fail(`delete result: ${JSON.stringify(d)}`);
  const sort = (list) => list.map(x => JSON.stringify(x)).sort();
  const gotDeleted = sort(d.deleted.map(relOf));
  const wantDeleted = sort(JSON.parse(deletedJson));
  if (JSON.stringify(gotDeleted) !== JSON.stringify(wantDeleted)) fail(`deleted ${JSON.stringify(gotDeleted)}, wanted ${JSON.stringify(wantDeleted)}`);
  for (const [key, wantJson] of [['skipped', skippedJson], ['failed', failedJson]]) {
    const got = sort(d[key].map(x => [relOf(x.rel_b64), x.reason]));
    const want = sort(JSON.parse(wantJson));
    if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${key} ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
  }
}

function shell(spec, script) {
  const parts = spec.trim().split(/\s+/);
  const command = parts.shift();
  return { command, args: [...parts, script] };
}

function writeCases(script, root, sh) {
  const { command, args } = shell(sh, script);
  const run = (file, content, expected) => spawnSync(command, args, {
    encoding: 'buffer',
    env: { ...process.env, BOSUN_PARAM_path: file, BOSUN_PARAM_content: content, BOSUN_PARAM_expected_sha256: expected, BOSUN_PARAM_jail: root },
  });
  const cases = [['nl.txt', 'a\n'], ['nonl.txt', 'a'], ['crlf.txt', 'a\r\n']];
  for (const [name, content] of cases) {
    const file = path.join(root, name);
    const r = run(file, content, '');
    if (r.status !== 0) fail(`write ${name}: ${r.stderr.toString()}`);
    const got = fs.readFileSync(file);
    if (!got.equals(Buffer.from(content))) fail(`write ${name} changed the bytes: ${JSON.stringify(got)}`);
  }
  const nl = path.join(root, 'nl.txt');
  if (run(nl, 'b\n', '0'.repeat(64)).status === 0) fail('stale write succeeded');
  const link = path.join(root, 'write-link');
  try { fs.unlinkSync(link); } catch { /* first run */ }
  fs.symlinkSync(nl, link);
  const expected = crypto.createHash('sha256').update('a\n').digest('hex');
  if (run(link, 'x', expected).status === 0) fail('write followed a symlink');
}

function archiveStream(file) {
  const b = fs.readFileSync(file);
  const nl = b.indexOf(10);
  if (nl < 0) fail('archive stream has no header line');
  let header;
  try { header = JSON.parse(b.subarray(0, nl).toString('utf8')); }
  catch (err) { fail(`archive header is not JSON: ${err.message}`); }
  if (!String(header.name).endsWith('.tar.gz')) fail(`archive name is not .tar.gz: ${JSON.stringify(header)}`);
  if (b[nl + 1] !== 0x1f || b[nl + 2] !== 0x8b) fail('archive body is not gzip');
  const tar = zlib.gunzipSync(b.subarray(nl + 1));
  const names = [];
  let off = 0;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const size = parseInt(h.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    if (name) names.push(name);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  const wanted = arg(4) || 'space name';
  if (!names.some((n) => n.endsWith(wanted))) fail(`archive members missing ${JSON.stringify(wanted)}: ${JSON.stringify(names)}`);
}

switch (cmd) {
  case 'fixtures': fixtures(arg(3)); break;
  case 'read-nul': checkReadNul(arg(3)); break;
  case 'capabilities': checkCapabilities(arg(3)); break;
  case 'boot-listing': checkBootListing(arg(3), arg(4), arg(5)); break;
  case 'boot-read': checkBootRead(arg(3), arg(4)); break;
  case 'ok-json': checkOk(process.argv.slice(3)); break;
  case 'search': checkSearch(arg(3), arg(4)); break;
  case 'perf-fixtures': perfFixtures(arg(3), arg(4)); break;
  case 'count-items': countItems(arg(3), arg(4)); break;
  case 'truncated': checkTruncated(arg(3), arg(4)); break;
  case 'truncated-no-total': checkTruncatedNoTotal(arg(3), arg(4)); break;
  case 'kinds': checkKinds(arg(3)); break;
  case 'tree': checkTree(arg(3), arg(4), arg(5)); break;
  case 'tree-unreadable': checkTreeUnreadable(arg(3), arg(4)); break;
  case 'tree-truncated': checkTreeTruncated(arg(3), arg(4)); break;
  case 'hash': checkHash(arg(3), arg(4)); break;
  case 'refs': refs(arg(3), process.argv.slice(4)); break;
  case 'dir-refs': dirRefs(arg(3), process.argv.slice(4)); break;
  case 'b64': b64(arg(3)); break;
  case 'touch-mtime': touchMtime(arg(3), arg(4)); break;
  case 'mtime': checkMtime(arg(3), arg(4), arg(5)); break;
  case 'mtime-of': mtimeOf(arg(3)); break;
  case 'delete-result': checkDeleteResult(arg(3), arg(4), arg(5), arg(6)); break;
  case 'touched': touched(arg(3)); break;
  case 'check-apply': checkApply(arg(3), arg(4)); break;
  case 'check-result': checkResult(arg(3), arg(4)); break;
  case 'write-cases': writeCases(arg(3), arg(4), arg(5)); break;
  case 'archive-stream': archiveStream(arg(3)); break;
  case 'sha256': process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(arg(3))).digest('hex')); break;
  default: fail(`unknown helper: ${cmd}`);
}
