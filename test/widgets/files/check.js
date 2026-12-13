'use strict';
const fs = require('fs');
const path = require('path');

const out = process.argv[2];
const root = process.argv[3];
const read = (name) => JSON.parse(fs.readFileSync(path.join(out, name), 'utf8').split(/\r?\n/).filter(line => !line.startsWith('DONE ')).join('\n'));
const has = (p) => fs.existsSync(p);
let bad = 0;
function ok(cond, what) {
  if (!cond) { console.error(`FAIL ${what}`); bad = 1; }
}

const list = read('list.json');
ok(Array.isArray(list.items), 'list has items');
const byName = new Map(list.items.map(i => [i.name, i]));
ok(byName.has('unicode-é'), 'unicode name is listed as itself');
ok(byName.has('star*'), 'star name is listed');
ok(byName.has('-leading') || !has(path.join(root, '-leading')), 'leading dash is handled');
const invalid = list.items.find(i => i.invalid === true);
ok(!!invalid, 'the invalid UTF-8 name is flagged');
ok(!!invalid && typeof invalid.name_b64 === 'string' && invalid.name_b64.length > 0, 'the invalid name has name_b64');
ok(list.items.every(i => typeof i.name === 'string' && !i.name.includes('\u0000')), 'no NUL in names');
ok(!has(path.join(root, 'PWNED')) && !has(path.join(root, 'PWNED2')), 'no command ran from a name');

const roots = read('roots.json');
ok(roots.roots.length === 2, 'roots outside the jail are left out');

ok(has(path.join(root, 'renamed')), 'rename worked');
ok(!has(path.join(root, '$(touch PWNED)')), 'the old command-substitution name is gone');
ok(has(path.join(root, 'newline-renamed')), 'newline name renamed');
ok(fs.readFileSync(path.join(root, 'keep'), 'utf8') === 'keep\n' && has(path.join(root, 'renamed')), 'rename refused to overwrite');
ok(has(path.join(root, 'sub', 'renamed')), 'copy worked');
ok(has(path.join(root, 'sub', 'space name')), 'move worked');
ok(!has(path.join(root, 'self', 'self')), 'copy into itself was refused');
ok(!has(path.join(root, 'semi;colon')) && !has(path.join(root, '-leading')), 'delete worked');

ok(fs.readFileSync(path.join(root, 'uploaded.txt'), 'utf8') === 'uploaded body\n', 'upload wrote the exact bytes');
const dl = fs.readFileSync(path.join(out, 'download.bin'));
const nl = dl.indexOf(10);
const header = JSON.parse(dl.subarray(0, nl).toString('utf8'));
ok(header.name === 'uploaded.txt' && header.size === Buffer.byteLength('uploaded body\n'), 'download header');
ok(dl.subarray(nl + 1).toString('utf8') === 'uploaded body\n', 'download body');

ok(fs.readFileSync(path.join(root, 'renamed'), 'utf8') === 'edited text', 'write saved the new text');
ok((fs.statSync(path.join(root, 'renamed')).mode & 0o777) === 0o600, 'chmod set 600');

ok(has(path.join(root, 'bundle.tar.gz')), 'archive created');
const archiveList = read('archive-list.json');
ok(archiveList.items.some(i => i.name === './renamed' || i.name === 'renamed'), 'archive lists the item');
ok(has(path.join(root, 'unpack', 'renamed')), 'archive extracted');

const search = read('search.json');
ok(search.items.some(i => i.name === 'renamed'), 'search found the item');
const du = read('du.json');
ok(du.items.length > 0, 'du listed sizes');

const jail = read('jail.json');
ok(typeof jail.error === 'string' && /outside/.test(jail.error), 'jail refused /etc/passwd');
const jailLink = read('jail-link.json');
ok(typeof jailLink.error === 'string' && /outside/.test(jailLink.error), 'jail refused a symlink that points outside');
const extractEvil = read('extract-evil.json');
ok(typeof extractEvil.error === 'string' && /unsafe path/.test(extractEvil.error), 'extract refused a traversal member');
ok(!has(path.join(root, 'escaped')), 'no traversal member was written');

if (bad) process.exit(1);
