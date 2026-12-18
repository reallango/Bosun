import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { dockerScriptText } from '../../../test/docker-script-text';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation } from './runtime/script-run';

// The file identity audit against a fake `docker` and a real temporary tree. It only reads metadata, so the tests can
// create files and set their modes; the owner check is tested by expecting a uid that the current user is not.
const hasSh = process.platform !== 'win32' && spawnSync('sh', ['-c', 'exit 0']).status === 0;
const US = '\x1f';
const uidOf = () => (process as unknown as { getuid?: () => number }).getuid?.() ?? 1000;
const gidOf = () => (process as unknown as { getgid?: () => number }).getgid?.() ?? 1000;
const UID = uidOf();
const GID = gidOf();

let root = '';
let bin = '';
let home = '';
let log = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-identity-'));
  bin = path.join(root, 'bin');
  home = path.join(root, 'home');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');
});

afterEach(() => {
  const unlock = (p: string) => {
    try { fs.chmodSync(p, 0o700); } catch { /* not a directory or gone */ }
    let entries: string[] = [];
    try { entries = fs.readdirSync(p); } catch { return; }
    for (const e of entries) {
      const c = path.join(p, e);
      try { if (fs.lstatSync(c).isDirectory()) unlock(c); } catch { /* gone */ }
    }
  };
  unlock(root);
  fs.rmSync(root, { recursive: true, force: true });
});

const fake = (opts: { uid?: string; gid?: string; umask?: string; mode?: string; preset?: string; mounts?: string; volume?: string } = {}) => {
  const uid = opts.uid === undefined ? String(UID) : opts.uid;
  const gid = opts.gid === undefined ? String(GID) : opts.gid;
  const umask = opts.umask === undefined ? '002' : opts.umask;
  const mounts = opts.mounts ?? '';
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
[ "$1" = ps ] && [ $# -eq 1 ] && exit 0
line="CALL docker"
for a in "$@"; do line="$line
ARG $a"; done
printf '%s\\n' "$line" >> "$LOG"
case "$1" in
  inspect)
    case "$*" in
      *'UID {{json'*)
        if [ -n "${uid}" ]; then printf 'UID "%s"\\n' "${uid}"; else printf 'UID null\\n'; fi
        if [ -n "${gid}" ]; then printf 'GID "%s"\\n' "${gid}"; else printf 'GID null\\n'; fi
        if [ -n "${umask}" ]; then printf 'UMASK "%s"\\n' "${umask}"; else printf 'UMASK null\\n'; fi
        printf 'GROUPS null\\nMODE "%s"\\nPRESET "%s"\\n' "${opts.mode ?? 'env'}" "${opts.preset ?? 'unraid'}"
        printf '%s' '${mounts}'
        ;;
      *'index .Config.Labels "bosun.identity.uid"'*)
        printf '%s %s\\n' "${uid}" "${gid}"
        ;;
      *) exit 0 ;;
    esac ;;
  volume)
    case "$*" in
      *'{{.Mountpoint}}'*) [ -n "${opts.volume ?? ''}" ] && printf '%s\\n' "${opts.volume}" || exit 1 ;;
      *) exit 1 ;;
    esac ;;
esac
exit 0
`, { mode: 0o755 });
};

const mount = (type: string, name: string, source: string, dest: string, rw = true) => `MNT ${type}${US}${name}${US}${source}${US}${dest}${US}${rw}\n`;

const run = (file: string, params: Record<string, string> = {}, env: Record<string, string> = {}) => {
  const inv = buildScriptInvocation('linux', dockerScriptText(file), params, { stdinParams: [] });
  return spawnSync('sh', ['-c', inv.command], {
    input: inv.stdin, encoding: 'utf8', cwd: bin,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, LOG: log, BOSUN_IDENTITY_NO_AUTO: '1', ...env },
  });
};

const audit = (mode = 'full', env: Record<string, string> = {}) => {
  const r = run('identity_audit.sh', { name: 'web', mode }, env);
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout.trim()).not.toMatch(/^ERROR/);
  return JSON.parse(r.stdout.trim());
};

const dataDir = () => {
  const d = path.join(root, 'data');
  fs.mkdirSync(d);
  fs.chmodSync(d, 0o775);
  return d;
};
const write = (file: string, mode: number) => {
  fs.writeFileSync(file, 'x');
  fs.chmodSync(file, mode);
};
const lastFile = () => path.join(home, '.bosun', 'identity', 'web.last.full.json');
const quickFile = () => path.join(home, '.bosun', 'identity', 'web.last.quick.json');
const markerFile = () => path.join(home, '.bosun', 'identity', 'web.marker');

describe.skipIf(!hasSh)('file identity audit', () => {
  it('full: reports owner, group and mode mismatches with the umask rule', () => {
    const d = dataDir();
    write(path.join(d, 'ok.txt'), 0o664);
    write(path.join(d, 'wide.txt'), 0o666);
    fs.mkdirSync(path.join(d, 'sub'));
    fs.chmodSync(path.join(d, 'sub'), 0o775);
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    expect(j).toMatchObject({ container: 'web', mode: 'full', complete: true, roots: [d] });
    expect(j.counts).toEqual({ owner: 0, group: 0, mode: 1, modeWider: 1, modeNarrower: 0, total: 1, info: 0 });
    expect(j.examples).toHaveLength(1);
    expect(j.examples[0]).toMatchObject({ path: path.join(d, 'wide.txt'), mode: '0666', kinds: ['mode'], modeNote: 'wider' });
    expect(j.examples[0].summary).toContain('mode 0666, expected 0664 (wider)');
    expect(fs.statSync(lastFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(markerFile()).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(d, '.marker'))).toBe(false);
  });

  it('tests the owner and group checks with an expected uid and gid the current user is not', () => {
    const d = dataDir();
    write(path.join(d, 'ok.txt'), 0o664);
    write(path.join(d, 'wide.txt'), 0o666);
    fake({ uid: String(UID + 1), gid: String(GID + 1), mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    expect(j.counts).toEqual({ owner: 3, group: 3, mode: 1, modeWider: 1, modeNarrower: 0, total: 3, info: 0 });
    expect(j.examples.find((e: { path: string }) => e.path.endsWith('wide.txt')).kinds).toEqual(['owner', 'group', 'mode']);
  });

  it('applies umask 022 and 077 to the group and other bits', () => {
    const d = dataDir();
    fs.chmodSync(d, 0o755);
    write(path.join(d, 'a'), 0o644);
    write(path.join(d, 'b'), 0o664);
    write(path.join(d, 'c'), 0o600);
    fake({ umask: '022', mounts: mount('bind', '', d, '/data') });
    let j = audit('full');
    expect(j.counts).toEqual({ owner: 0, group: 0, mode: 1, modeWider: 1, modeNarrower: 0, total: 1, info: 0 });
    expect(j.examples).toHaveLength(1);
    expect(j.examples[0].summary).toContain('(wider)');
    expect(j.examples[0].path).toBe(path.join(d, 'b'));

    fs.chmodSync(d, 0o700);
    fs.rmSync(path.join(d, 'b'));
    fs.rmSync(path.join(d, 'c'));
    write(path.join(d, 'a'), 0o600);
    write(path.join(d, 'b'), 0o644);
    fake({ umask: '077', mounts: mount('bind', '', d, '/data') });
    j = audit('full');
    expect(j.counts).toEqual({ owner: 0, group: 0, mode: 1, modeWider: 1, modeNarrower: 0, total: 1, info: 0 });
    expect(j.examples[0]).toMatchObject({ path: path.join(d, 'b'), mode: '0644', modeNote: 'wider' });
  });

  it('does not check the mode when there is no umask, and says so', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o600);
    fake({ umask: '', mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    expect(j.expected.umask).toBeNull();
    expect(j.counts).toEqual({ owner: 0, group: 0, mode: 0, modeWider: 0, modeNarrower: 0, total: 0, info: 0 });
    expect(j.note).toContain('no umask set: the mode is not checked');
  });

  it('quick checks only files newer than the marker (or the last 24 hours without one); full checks everything', () => {
    const d = dataDir();
    const old = path.join(d, 'old.txt');
    write(old, 0o664);
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000);
    fs.utimesSync(old, twoDaysAgo, twoDaysAgo);
    fs.utimesSync(d, twoDaysAgo, twoDaysAgo);
    write(path.join(d, 'new.txt'), 0o664);
    fake({ mounts: mount('bind', '', d, '/data') });

    let j = audit('quick');
    expect(j.examined).toBe(2); // the folder (its mtime changed) and the new file
    expect(j.examples).toHaveLength(0);
    expect(fs.existsSync(markerFile())).toBe(true);

    j = audit('full');
    expect(j.examined).toBe(3); // + old.txt
    expect(j.complete).toBe(true);

    spawnSync('sleep', ['1.1']);
    write(path.join(d, 'newer.txt'), 0o664);
    j = audit('quick');
    expect(j.examined).toBe(2); // the folder and newer.txt, not new.txt
    expect(j.complete).toBe(true);
  });

  it('does not advance the marker when an entry cap stops the scan', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o664);
    write(path.join(d, 'b'), 0o664);
    write(path.join(d, 'c'), 0o664);
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full', { BOSUN_IDENTITY_MAX_ENTRIES: '1' });
    expect(j.complete).toBe(false);
    expect(j.examined).toBe(1);
    expect(j.note).toContain('stopped at the entry limit');
    expect(fs.existsSync(markerFile())).toBe(false);
    const ok = audit('full');
    expect(ok.complete).toBe(true);
    expect(fs.existsSync(markerFile())).toBe(true);
  });

  it('reports a time limit without advancing the marker', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o664);
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('quick', { BOSUN_IDENTITY_WALL_SEC: '0' });
    expect(j).toMatchObject({ complete: false, examined: 0 });
    expect(j.note).toContain('stopped at the time limit');
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it('caps the examples at 25 and escapes control characters in a path', () => {
    const d = dataDir();
    for (let i = 0; i < 30; i++) write(path.join(d, `f${String(i).padStart(2, '0')}`), 0o666);
    fake({ mounts: mount('bind', '', d, '/data') });
    let j = audit('full');
    expect(j.counts.mode).toBe(30);
    expect(j.examples).toHaveLength(25);
    for (let i = 0; i < 30; i++) fs.rmSync(path.join(d, `f${String(i).padStart(2, '0')}`));
    const weird = path.join(d, 'a"b\nc');
    write(weird, 0o666);
    j = audit('full');
    expect(j.examples).toHaveLength(1);
    expect(j.examples[0].path).toBe(weird);
    expect(JSON.stringify(j)).toContain('a\\"b\\nc');
  });

  it('caps each example path at 500 characters', () => {
    const d = dataDir();
    let dir = d;
    for (let i = 0; i < 8; i++) {
      dir = path.join(dir, 'd'.repeat(60) + i);
      fs.mkdirSync(dir);
      fs.chmodSync(dir, 0o775);
    }
    const long = path.join(dir, 'file');
    write(long, 0o666);
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    const ex = j.examples.find((e: { path: string }) => e.path.startsWith(long.slice(0, 100)));
    expect(ex.path.length).toBe(500);
    expect(ex.path.endsWith('...')).toBe(true);
  });

  it('counts only owner, group and wider modes as mismatches; narrower modes are informational and private files are exempt', () => {
    const d = dataDir(); // 0775, expected under umask 002
    fs.mkdirSync(path.join(d, 'sub'));
    fs.chmodSync(path.join(d, 'sub'), 0o755); // directory: narrower, informational
    write(path.join(d, 'plain.txt'), 0o644); // narrower, informational
    write(path.join(d, 'key.pem'), 0o600); // private file: mode check exempt
    write(path.join(d, 'open.txt'), 0o666); // wider, a mismatch
    write(path.join(d, 'wrong.txt'), 0o664); // owner only, a mismatch
    const realStat = spawnSync('sh', ['-c', 'command -v stat'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'stat'), `#!/bin/sh
shift 2
for p in "$@"; do
  line=$(${realStat} -c 'BOSUN %u %g %a %f %n' "$p")
  case "$p" in */wrong.txt) line=$(printf '%s\n' "$line" | sed 's/^BOSUN [0-9][0-9]* /BOSUN 12345 /');; esac
  printf '%s\n' "$line"
done
`, { mode: 0o755 });
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    expect(j.counts).toEqual({ owner: 1, group: 0, mode: 3, modeWider: 1, modeNarrower: 2, total: 2, info: 2 });
    expect(j.examples.filter((e: { info?: boolean }) => e.info === true)).toHaveLength(2);
    expect(j.examples.filter((e: { info?: boolean }) => e.info !== true)).toHaveLength(2);
    expect(j.examples.slice(0, 2).every((e: { info?: boolean }) => e.info !== true)).toBe(true);
    expect(j.examples.find((e: { path: string }) => e.path.endsWith('key.pem'))).toBeUndefined();
    expect(j.examples.find((e: { path: string }) => e.path.endsWith('wrong.txt'))).toMatchObject({ kinds: ['owner'], modeNote: '' });
    expect(j.examples.find((e: { path: string }) => e.path.endsWith('open.txt'))).toMatchObject({ kinds: ['mode'], modeNote: 'wider' });
    expect(j.message).toContain('2 mismatches');
    expect(j.message).toContain('2 stricter than expected (informational)');
  });

  it('lists mismatch examples first, then at most five informational examples, with a total cap of 25', () => {
    const d = dataDir();
    for (let i = 0; i < 24; i++) write(path.join(d, `wide-${String(i).padStart(2, '0')}`), 0o666);
    for (let i = 0; i < 8; i++) write(path.join(d, `narrow-${String(i).padStart(2, '0')}`), 0o644);
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    expect(j.counts).toMatchObject({ modeWider: 24, modeNarrower: 8, total: 24, info: 8 });
    expect(j.examples).toHaveLength(25);
    expect(j.examples.filter((e: { info?: boolean }) => e.info === true)).toHaveLength(1);
    expect(j.examples.slice(0, 24).every((e: { info?: boolean }) => e.info !== true)).toBe(true);
    expect(j.examples[24]).toMatchObject({ info: true, modeNote: 'narrower' });
  });

  it('caps informational examples at five when there are no mismatches', () => {
    const d = dataDir();
    for (let i = 0; i < 8; i++) write(path.join(d, `narrow-${String(i).padStart(2, '0')}`), 0o644);
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    expect(j.counts).toMatchObject({ modeWider: 0, modeNarrower: 8, total: 0, info: 8 });
    expect(j.examples).toHaveLength(5);
    expect(j.examples.every((e: { info?: boolean }) => e.info === true)).toBe(true);
  });

  it('reports elapsedMs from the shell clock, so a host without awk systime() still gets a value', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o664);
    const realStat = spawnSync('sh', ['-c', 'command -v stat'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'stat'), `#!/bin/sh\nsleep 2\nexec ${realStat} "$@"\n`, { mode: 0o755 });
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    expect(j.elapsedMs).toBeGreaterThan(0);
  });

  it('skips read-only mounts, files, the Docker socket, system paths and nested roots', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o664);
    const ro = path.join(root, 'ro');
    fs.mkdirSync(ro);
    write(path.join(ro, 'a'), 0o664);
    const fileSource = path.join(root, 'file');
    fs.writeFileSync(fileSource, 'x');
    const vol = path.join(root, 'vol');
    fs.mkdirSync(vol);
    write(path.join(vol, 'a'), 0o664);
    const nested = path.join(d, 'nested');
    fs.mkdirSync(nested);
    write(path.join(nested, 'a'), 0o664);
    fake({
      volume: vol,
      mounts: [
        mount('bind', '', d, '/data'),
        mount('bind', '', nested, '/nested'), // nested in d: scanned once
        mount('bind', '', ro, '/ro', false),
        mount('bind', '', fileSource, '/file'),
        mount('bind', '', '/etc', '/etc'),
        mount('bind', '', '/', '/root'),
        mount('bind', '', '/var/run/docker.sock', '/sock'),
        mount('volume', 'vol', vol, '/vol'),
      ].join(''),
    });
    const j = audit('full');
    expect(j.roots).toEqual([d, vol]);
    expect(j.examined).toBe(6); // d, a, nested, nested/a, vol, vol/a
  });

  it('says a container without both labels has no identity and writes nothing', () => {
    const d = dataDir();
    fake({ uid: '', gid: '', mounts: mount('bind', '', d, '/data') });
    const j = audit('quick');
    expect(j).toMatchObject({ expected: null, complete: true, examined: 0, counts: { owner: 0, group: 0, mode: 0, modeWider: 0, modeNarrower: 0, total: 0, info: 0 } });
    expect(j.note).toBe('no file identity on this container');
    expect(fs.existsSync(lastFile())).toBe(false);
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it('says when there is no writable folder to scan', () => {
    fake({ mounts: '' });
    const j = audit('quick');
    expect(j).toMatchObject({ roots: [], unreadable: [], examined: 0, complete: true, partial: false, noFolders: true });
    expect(j.note).toBe('this container has no writable folders to check');
    expect(j.message).toContain('no writable folders to check');
    expect(fs.existsSync(markerFile())).toBe(true);
  });

  const isRoot = (process as unknown as { getuid?: () => number }).getuid?.() === 0;
  const unreadableDir = () => {
    const d = fs.mkdtempSync(path.join(root, 'unreadable-'));
    fs.chmodSync(d, 0o000);
    return d;
  };

  it.skipIf(isRoot)('keeps a named volume Mountpoint that this account cannot read and calls it unreadable', () => {
    const v = unreadableDir();
    fake({ mounts: mount('volume', 'data', '', '/data'), volume: v });
    const j = audit('full');
    expect(j).toMatchObject({
      complete: true, partial: true, allUnreadable: true, noFolders: false, examined: 0,
      roots: [v], unreadable: [v],
    });
    expect(j.note).toContain('1 folder(s) could not be read');
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it.skipIf(isRoot)('keeps a bind source under an untraversable parent and calls it unreadable', () => {
    const parent = path.join(root, 'locked-parent');
    const src = path.join(parent, 'data');
    fs.mkdirSync(src, { recursive: true });
    fs.chmodSync(parent, 0o000);
    fake({ mounts: mount('bind', '', src, '/data') });
    const j = audit('full');
    expect(j).toMatchObject({
      complete: true, partial: true, allUnreadable: true, noFolders: false, examined: 0,
      roots: [src], unreadable: [src],
    });
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it.skipIf(isRoot)('reports every root it cannot read, advances no marker and marks the result partial', () => {
    const d = unreadableDir();
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    expect(j).toMatchObject({ complete: true, partial: true, allUnreadable: true, examined: 0, roots: [d], unreadable: [d] });
    expect(j.note).toContain('1 folder(s) could not be read');
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it.skipIf(isRoot)('scans the readable root and reports the other one as unreadable', () => {
    const good = dataDir();
    write(path.join(good, 'a'), 0o666);
    const bad = unreadableDir();
    fake({ uid: '4242', mounts: `${mount('bind', '', good, '/good')}${mount('bind', '', bad, '/bad')}` });
    const j = audit('full');
    expect(j).toMatchObject({ complete: true, partial: true, allUnreadable: false, unreadable: [bad] });
    expect(j.examined).toBeGreaterThan(0);
    expect(j.note).toContain('1 folder(s) could not be read');
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it.skipIf(isRoot)('counts permission errors inside a readable root as unreadable entries', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o666);
    const sub = path.join(d, 'sub');
    fs.mkdirSync(sub);
    fs.chmodSync(sub, 0o000);
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full');
    expect(j).toMatchObject({ complete: true, partial: true, allUnreadable: false, unreadable: [] });
    expect(j.unreadableEntries).toBeGreaterThan(0);
    expect(j.note).toContain('could not be read');
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it('stops a find that outlives the wall limit and does not advance the marker', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o666);
    const realFind = spawnSync('sh', ['-c', 'command -v find'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'find'), `#!/bin/sh\nsleep 5\nexec ${realFind} "$@"\n`, { mode: 0o755 });
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full', { BOSUN_IDENTITY_WALL_SEC: '1' });
    expect(j).toMatchObject({ complete: false, partial: false });
    expect(j.note).toContain('stopped at the time limit');
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it('treats BusyBox timeout exit 143 as the wall limit and keeps its message out of find.err', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o666);
    fs.writeFileSync(path.join(bin, 'timeout'), `#!/bin/sh
case "$*" in *true*) exit 0 ;; esac
printf 'Terminated\n' >&2
exit 143
`, { mode: 0o755 });
    fake({ mounts: mount('bind', '', d, '/data') });
    const j = audit('full', { BOSUN_IDENTITY_WALL_SEC: '1' });
    expect(j).toMatchObject({ complete: false, partial: false });
    expect(j.note).toContain('stopped at the time limit');
    expect(fs.existsSync(markerFile())).toBe(false);
  });

  it('starts a quick check in the background after a stop, and does not wait for it', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o666);
    fake({ mounts: mount('bind', '', d, '/data') });
    // A slow stat proves the action does not wait for the check.
    const realStat = spawnSync('sh', ['-c', 'command -v stat'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'stat'), `#!/bin/sh\nsleep 1.5\nexec ${realStat} "$@"\n`, { mode: 0o755 });
    const done = path.join(home, 'done');
    const started = Date.now();
    const r = run('control.sh', { name: 'web', op: 'stop' }, { BOSUN_IDENTITY_NO_AUTO: '0', BOSUN_IDENTITY_DONE: done });
    const elapsed = Date.now() - started;
    expect(r.stdout).toContain('DONE stop: web');
    expect(elapsed).toBeLessThan(1000);
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(done) && Date.now() < deadline) spawnSync('sleep', ['0.1']);
    expect(fs.existsSync(done)).toBe(true);
    expect(fs.existsSync(quickFile())).toBe(true);
    const j = JSON.parse(fs.readFileSync(quickFile(), 'utf8'));
    expect(j.mode).toBe('quick');
    expect(j.counts.mode).toBeGreaterThan(0);
  });

  it('does not start the automatic check when BOSUN_IDENTITY_NO_AUTO is set', () => {
    const d = dataDir();
    fake({ mounts: mount('bind', '', d, '/data') });
    run('control.sh', { name: 'web', op: 'stop' }, { BOSUN_IDENTITY_NO_AUTO: '1' });
    spawnSync('sleep', ['0.5']);
    expect(fs.existsSync(quickFile())).toBe(false);
  });

  it('does not start a check for start, or for a container without an identity', () => {
    const d = dataDir();
    fake({ mounts: mount('bind', '', d, '/data') });
    run('control.sh', { name: 'web', op: 'start' });
    expect(fs.existsSync(quickFile())).toBe(false);
    fake({ uid: '', gid: '', mounts: mount('bind', '', d, '/data') });
    const done = path.join(home, 'done');
    run('control.sh', { name: 'web', op: 'restart' }, { BOSUN_IDENTITY_NO_AUTO: '0', BOSUN_IDENTITY_DONE: done });
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(done) && Date.now() < deadline) spawnSync('sleep', ['0.1']);
    expect(fs.existsSync(done)).toBe(true);
    expect(fs.existsSync(quickFile())).toBe(false);
  });
});

describe('the identity datasets', () => {
  const last = () => JSON.parse(run('identity_last.sh', { name: 'web' }).stdout.trim());
  const examples = () => JSON.parse(run('identity_examples.sh', { name: 'web' }).stdout.trim());

  it('serves the expected identity and the saved counts, and the example paths separately', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o666);
    fake({ uid: '4242', mounts: mount('bind', '', d, '/data') });
    audit('full');
    const l = last();
    expect(l.hasIdentity).toBe(true);
    expect(l.hasLast).toBe(true);
    expect(l.expected).toMatchObject({ uid: 4242, gid: GID, umask: '002', mode: 'env', preset: 'unraid' });
    // The mount root itself and the file inside it both belong to the test user, not 4242.
    expect(l.full.counts.owner).toBe(2);
    expect(l.full.counts).toMatchObject({ modeWider: 1, modeNarrower: 0, info: 0 });
    expect(l.full.complete).toBe(true);
    expect(l.full.partial).toBe(false);
    expect(l.full.checkedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(l.quick).toBeNull();
    const e = examples();
    expect(e.examples).toHaveLength(2);
    expect(e.examples).toContainEqual(expect.objectContaining({ path: path.join(d, 'a'), kinds: expect.arrayContaining(['owner']) }));
  });

  it('keeps the full result when a newer quick check finds nothing new', () => {
    const d = dataDir();
    write(path.join(d, 'a'), 0o664);
    fake({ uid: '4242', mounts: mount('bind', '', d, '/data') });
    const f = audit('full');
    expect(f.counts.total).toBeGreaterThan(0);
    const q = audit('quick');
    expect(q.counts.total).toBe(0);
    expect(fs.existsSync(lastFile())).toBe(true);
    expect(fs.existsSync(quickFile())).toBe(true);
    expect(fs.statSync(lastFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(quickFile()).mode & 0o777).toBe(0o600);
    const l = last();
    expect(l.full.counts.total).toBe(f.counts.total);
    expect(l.quick.counts.total).toBe(0);
    expect(examples().examples.length).toBeGreaterThan(0);
  });

  it('passes a partial last result through to the panel', () => {
    fake({});
    const state = path.join(home, '.bosun', 'identity');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'web.last.json'), JSON.stringify({
      checkedAt: '2026-12-17T08:00:00Z', mode: 'quick', complete: true, partial: true,
      allUnreadable: true, noFolders: false,
      elapsedMs: 5, examined: 2, counts: { owner: 0, group: 0, mode: 0, total: 0 },
      note: '1 folder(s) could not be read by the Bosun account, so they were not checked',
    }));
    const l = last();
    expect(l.quick).toMatchObject({ partial: true, complete: true, allUnreadable: true, noFolders: false });
    expect(l.quick.note).toContain('could not be read');
  });

  it('passes a no-folders last result through to the panel', () => {
    fake({});
    const state = path.join(home, '.bosun', 'identity');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'web.last.json'), JSON.stringify({
      checkedAt: '2026-12-17T08:00:00Z', mode: 'quick', complete: true, partial: false,
      allUnreadable: false, noFolders: true,
      elapsedMs: 1, examined: 0, counts: { owner: 0, group: 0, mode: 0, total: 0 },
      note: 'this container has no writable folders to check',
    }));
    const l = last();
    expect(l.quick).toMatchObject({ noFolders: true, allUnreadable: false, complete: true });
    expect(l.quick.note).toContain('no writable folders');
  });

  it('says a container without an identity has none, and one with an identity but no check has no result', () => {
    fake({ uid: '', gid: '' });
    const none = last();
    expect(none).toMatchObject({ hasIdentity: false, hasLast: false, full: null, quick: null });
    fake({ mounts: mount('bind', '', dataDir(), '/data') });
    const unchecked = last();
    expect(unchecked).toMatchObject({ hasIdentity: true, hasLast: false, full: null, quick: null });
    expect(examples().examples).toEqual([]);
  });
});
