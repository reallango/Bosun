import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation, parseScriptOutput, scriptFileFor } from './runtime/script-run';
import { supportsCovers } from './runtime/legacy-keys';
import { evalCond } from './runtime/spec';
import { validateManifest } from './package-manifest';
import { clearAdapterCache, getAdapter } from '@/lib/os/registry';
import { clearOsPackagesCache } from '@/lib/os/loader';

const dir = path.join(process.cwd(), 'widgets', 'updates', 'scripts');
const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
// These run fake package managers from a temporary folder on the PATH: that needs a real POSIX shell (Linux, as in the
// Docker build), not Git Bash on Windows, where a Windows temp path cannot be put in PATH.
const hasSh = process.platform !== 'win32' && spawnSync('sh', ['-c', 'exit 0']).status === 0;
const hasAwk = hasSh && spawnSync('sh', ['-c', 'command -v awk >/dev/null 2>&1']).status === 0;

/** Runs a script with a folder of fake package managers first on the PATH. */
function runWith(bin: string, script: string, env: Record<string, string> = {}, platform = 'linux') {
  const inv = buildScriptInvocation(platform, script, {});
  const shell = spawnSync('sh', ['-c', 'command -v sh'], { encoding: 'utf8' }).stdout.trim() || 'sh';
  const withPath = `PATH='${bin.replace(/\\/g, '/')}':"$PATH" ${inv.command}`;
  return spawnSync(shell, ['-c', withPath], { input: inv.stdin, encoding: 'utf8', env: { ...process.env, ...env } });
}

/** Runs a script with only the tools in `tools` on the PATH, so no real package manager is visible. */
function runWithOnly(tools: string, script: string) {
  const inv = buildScriptInvocation('linux', script, {});
  const shell = spawnSync('sh', ['-c', 'command -v sh'], { encoding: 'utf8' }).stdout.trim() || 'sh';
  return spawnSync(shell, ['-c', `PATH='${tools.replace(/\\/g, '/')}' ${inv.command}`], { input: inv.stdin, encoding: 'utf8', env: { ...process.env } });
}

/** A directory of symlinks to the shell tools the Linux scripts need, but no package manager. */
function toolDir(): string {
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-tools-'));
  for (const name of ['sh', 'mktemp', 'mkdir', 'rm', 'cat', 'awk', 'sed', 'grep', 'head', 'tail', 'sort', 'date', 'sleep', 'find']) {
    const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(tools, name));
  }
  return tools;
}

// -------------------------------------------------------------------------------------------------------------------
// Linux: the real scripts with fake package managers first on the PATH. Every fake records the call it got, so the tests
// check the order of the calls and their exact arguments as well as what the job log and the widget data show.
// -------------------------------------------------------------------------------------------------------------------
const shOf = spawnSync('sh', ['-c', 'command -v sh'], { encoding: 'utf8' }).stdout.trim() || 'sh';
const hasDash = hasSh && spawnSync('sh', ['-c', 'command -v dash >/dev/null 2>&1']).status === 0;
// listAgeHours reads the time of the apt update stamp, the partial folder or a list file with `find -printf`: that is GNU
// find, which every apt host has.
const hasFindPrintf = hasSh && spawnSync('sh', ['-c', 't=$(mktemp -d); find "$t" -printf "%T@\\n" >/dev/null 2>&1; r=$?; rm -rf "$t"; exit $r']).status === 0;
// The refresh command. APT::Update::Error-Mode=any makes a failed index download an error: without it apt 2.8 prints
// warnings only and exits 0 when there is no network.
const APT_UPDATE = 'apt-get -o APT::Update::Error-Mode=any -o DPkg::Lock::Timeout=120 update';
const SUDO_UPDATE = `sudo -n env DEBIAN_FRONTEND=noninteractive ${APT_UPDATE}`;

/** A folder of fake commands first on the PATH, with one log file holding every call they got. */
function fakeBin() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-fakepm-'));
  const log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');
  const fake = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // The apt fake logs the arguments it was called with, then runs the behaviour of the test.
  const apt = (body: string) => fake('apt-get', `printf 'apt-get %s\\n' "$*" >> "$BOSUN_TEST_CALLS"\n${body}`);
  // sudo -n <command> of the service account: passwordless, so it runs the command.
  const sudoOk = () => fake('sudo', `printf 'sudo %s\\n' "$*" >> "$BOSUN_TEST_CALLS"\nshift\n[ "$1" = "-n" ] && shift\nexec "$@"`);
  const calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const aptCalls = () => calls().filter(c => c.startsWith('apt-get '));
  const run = (script: string, env: Record<string, string> = {}, params: Record<string, string> = {}) => {
    const inv = buildScriptInvocation('linux', script, params);
    const r = spawnSync(shOf, ['-c', `PATH='${bin.replace(/\\/g, '/')}':"$PATH" ${inv.command}`], {
      input: inv.stdin, encoding: 'utf8', env: { ...process.env, BOSUN_TEST_CALLS: log, ...env },
    });
    return { ...r, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const done = () => fs.rmSync(bin, { recursive: true, force: true });
  return { bin, log, fake, apt, sudoOk, calls, aptCalls, run, done };
}

describe('OS Update Check, Linux check script', () => {
  let box: ReturnType<typeof fakeBin>;
  beforeEach(() => { box = fakeBin(); });
  afterEach(() => { box.done(); });
  const json = (r: { stdout: string }) => JSON.parse(r.stdout) as Record<string, any>;

  it.skipIf(!hasAwk)('reads apt: versions, the security origin, counts and the packages', () => {
    box.apt(`case " $* " in
  *" -s "*) printf '%s\\n' \\
    'Inst openssl [3.0.13-0ubuntu3.4] (3.0.13-0ubuntu3.5 Ubuntu:24.04/noble-security [amd64])' \\
    'Inst curl [8.5.0-2ubuntu10.4] (8.5.0-2ubuntu10.5 Ubuntu:24.04/noble-updates [amd64])' \\
    'Inst newpkg (1.0 Ubuntu:24.04/noble [amd64])' \\
    'Conf openssl (3.0.13-0ubuntu3.5 Ubuntu:24.04/noble-security [amd64])' ;;
  *) exit 7 ;;
esac`);
    const r = box.run(read('check.sh'));
    expect(r.status).toBe(0);
    const j = json(r);
    expect(j).toMatchObject({ manager: 'apt', updatesAvailable: 3, securityUpdates: 1, supported: true });
    expect(j.packages[0]).toEqual({ name: 'openssl', current_version: '3.0.13-0ubuntu3.4', new_version: '3.0.13-0ubuntu3.5', is_security: true });
    expect(j.packages[1]).toEqual({ name: 'curl', current_version: '8.5.0-2ubuntu10.4', new_version: '8.5.0-2ubuntu10.5', is_security: false });
    expect(j.packages[2]).toEqual({ name: 'newpkg', current_version: '', new_version: '1.0', is_security: false });
    // the background collection stays read-only: it only simulates the upgrade and never calls sudo
    expect(box.calls()).toEqual(['apt-get -s -o Debug::NoLocking=1 upgrade']);
  });

  it.skipIf(!hasAwk)('reads dnf check-update output, and leaves the list age out', () => {
    const tools = toolDir();
    try {
      fs.writeFileSync(path.join(tools, 'dnf'), "#!/bin/sh\nprintf 'kernel.x86_64  6.8.1-1.fc40  updates\\nopenssl.x86_64  3.2.1-2.fc40  updates-security\\n'\n", { mode: 0o755 });
      const r = runWithOnly(tools, read('check.sh'));
      expect(r.status).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j).toMatchObject({ manager: 'dnf', updatesAvailable: 2, securityUpdates: 1, rebootRequired: false, supported: true });
      expect(j.packages[0]).toEqual({ name: 'kernel.x86_64', current_version: '', new_version: '6.8.1-1.fc40', is_security: false });
      expect(j.listAgeHours).toBeUndefined();
      expect(j.listAgeNote).toBeUndefined();
    } finally { fs.rmSync(tools, { recursive: true, force: true }); }
  });

  it.skipIf(!hasAwk)('says so when nothing is pending, and reports no package manager when there is none', () => {
    box.apt(`case " $* " in *" -s "*) printf 'Reading package lists...\\n' ;; *) exit 7 ;; esac`);
    expect(json(box.run(read('check.sh')))).toMatchObject({ manager: 'apt', updatesAvailable: 0, securityUpdates: 0, supported: true, packages: [] });

    const tools = toolDir();
    try {
      const r = runWithOnly(tools, read('check.sh'));
      expect(r.status).toBe(0);
      const j = JSON.parse(r.stdout);
      expect(j).toMatchObject({ manager: 'none', updatesAvailable: 0, securityUpdates: 0, supported: false, packages: [] });
      expect(j.note).toMatch(/No supported package manager/);
    } finally { fs.rmSync(tools, { recursive: true, force: true }); }
  });

  it.skipIf(!hasAwk)('always prints valid JSON, even for package names with odd characters, and caps the list at 200', () => {
    const lines = Array.from({ length: 250 }, (_, i) => `Inst pkg${i}+x [1:2.${i}~rc1] (1:3.${i} Debian:12/stable-security [amd64])`).join('\\n');
    box.apt(`case " $* " in *" -s "*) printf '${lines}\\n' ;; *) exit 7 ;; esac`);
    const j = json(box.run(read('check.sh')));
    expect(j.updatesAvailable).toBe(250);
    expect(j.packages).toHaveLength(200);
    expect(j.packages[3].name).toBe('pkg3+x');
  });

  it.skipIf(!hasAwk)('refreshes the package list first when Check for updates asks for it', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://deb.debian.org/debian trixie InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) exit 7 ;;
esac`);
    const r = box.run(read('check.sh'), {}, { refresh: 'true' });
    // the widget data is one JSON document and nothing else, so a refresh never breaks it
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    const j = json(r);
    expect(j).toMatchObject({ manager: 'apt', updatesAvailable: 1 });
    expect(j.refreshError).toBeUndefined();
    expect(box.calls()).toEqual([
      SUDO_UPDATE,
      APT_UPDATE,
      'apt-get -s -o Debug::NoLocking=1 upgrade',
    ]);
  });

  it.skipIf(!hasAwk)('returns the list with a note when the refresh fails, so the result is never hidden', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'E: Failed to fetch https://user:s3cret@repo.example/x?token=tok3n 404  Not Found\\n' >&2; exit 100 ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) exit 7 ;;
esac`);
    const j = json(box.run(read('check.sh'), {}, { refresh: 'true' }));
    expect(j.updatesAvailable).toBe(1);
    expect(j.refreshError).toMatch(/The package list could not be refreshed/);
    expect(j.refreshError).toMatch(/404/);
    // a repository URL may carry credentials: they never reach the widget data
    expect(JSON.stringify(j)).not.toContain('s3cret');
    expect(JSON.stringify(j)).not.toContain('tok3n');
  });

  it.skipIf(!hasAwk)('names a missing passwordless sudo in the note, and still returns the list', () => {
    box.fake('sudo', 'echo "sudo: a password is required" >&2; exit 1');
    box.apt(`case " $* " in *" -s "*) printf 'Inst a [1] (2 x)\\n' ;; *) exit 7 ;; esac`);
    const j = json(box.run(read('check.sh'), {}, { refresh: 'true' }));
    expect(j.updatesAvailable).toBe(1);
    expect(j.refreshError).toMatch(/sudo: a password is required/);
  });

  it.skipIf(!hasAwk)('a refresh that only warned is a failure: no network is not an up-to-date host', () => {
    // apt 2.8 without network: exit 0, "W: Failed to fetch ... Temporary failure resolving" and no index at all.
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'W: Failed to fetch http://archive.ubuntu.com/ubuntu/dists/noble/InRelease  Temporary failure resolving\\nW: Some index files failed to download. They have been ignored, or old ones used instead.\\n' >&2; exit 0 ;;
  *" -s "*) : ;;
  *) exit 7 ;;
esac`);
    const j = json(box.run(read('check.sh'), {}, { refresh: 'true' }));
    expect(j.updatesAvailable).toBe(0);
    expect(j.refreshError).toMatch(/The package list could not be refreshed/);
    expect(j.refreshError).toMatch(/Some index files failed to download/);
  });

  it.skipIf(!hasAwk)('the harmless sudo hostname warning is not quoted as the reason', () => {
    box.fake('sudo', `printf 'sudo: unable to resolve host build-01: Temporary failure in name resolution\\n' >&2\nprintf 'W: Failed to fetch http://repo.example/x 404  Not Found\\n' >&2\nexit 1`);
    box.apt(`case " $* " in *" -s "*) printf 'Inst a [1] (2 x)\\n' ;; *) exit 7 ;; esac`);
    const j = json(box.run(read('check.sh'), {}, { refresh: 'true' }));
    expect(j.updatesAvailable).toBe(1);
    expect(j.refreshError).toMatch(/404  Not Found/);
    expect(j.refreshError).not.toMatch(/unable to resolve host/);
    expect(j.refreshError).not.toMatch(/name resolution/);
  });

  it.skipIf(!hasAwk || !hasFindPrintf)('reports how old the package list is from a list file, and notes it past a week', () => {
    const lists = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-lists-'));
    try {
      box.apt(`case " $* " in *" -s "*) printf 'Inst a [1] (2 x)\\n' ;; *) exit 7 ;; esac`);
      // no stamp and no partial folder: the list file is the last resort
      const env = { BOSUN_APT_LISTS: lists, BOSUN_APT_STAMP: path.join(lists, 'missing') };
      const file = path.join(lists, 'deb.debian.org_debian_dists_trixie_InRelease');
      fs.writeFileSync(file, 'x');
      const tenDaysAgo = Date.now() / 1000 - 10 * 24 * 3600;
      fs.utimesSync(file, tenDaysAgo, tenDaysAgo);
      const old = json(box.run(read('check.sh'), env));
      expect(old.listAgeHours).toBeGreaterThanOrEqual(239);
      expect(old.listAgeHours).toBeLessThanOrEqual(241);
      expect(old.listAgeNote).toBe('The package list is 10 days old. Check for updates to refresh it.');

      const now = Date.now() / 1000;
      fs.utimesSync(file, now, now);
      const fresh = json(box.run(read('check.sh'), env));
      expect(fresh.listAgeHours).toBe(0);
      expect(fresh.listAgeNote).toBeUndefined();
    } finally { fs.rmSync(lists, { recursive: true, force: true }); }
  });

  it.skipIf(!hasAwk || !hasFindPrintf)('prefers the partial folder apt touches on every update to the server time of the files', () => {
    // apt gives a list file the Last-Modified time of the server, so a list fetched a minute ago can look days old.
    const lists = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-lists-'));
    try {
      box.apt(`case " $* " in *" -s "*) printf 'Inst a [1] (2 x)\\n' ;; *) exit 7 ;; esac`);
      const file = path.join(lists, 'list');
      fs.writeFileSync(file, 'x');
      const fortyDaysAgo = Date.now() / 1000 - 40 * 24 * 3600;
      fs.utimesSync(file, fortyDaysAgo, fortyDaysAgo);
      const partial = path.join(lists, 'partial');
      fs.mkdirSync(partial);
      const threeHoursAgo = Date.now() / 1000 - 3 * 3600;
      fs.utimesSync(partial, threeHoursAgo, threeHoursAgo);
      const j = json(box.run(read('check.sh'), { BOSUN_APT_LISTS: lists, BOSUN_APT_STAMP: path.join(lists, 'missing') }));
      expect(j.listAgeHours).toBeGreaterThanOrEqual(2);
      expect(j.listAgeHours).toBeLessThanOrEqual(4);
      expect(j.listAgeNote).toBeUndefined();
    } finally { fs.rmSync(lists, { recursive: true, force: true }); }
  });

  it.skipIf(!hasAwk || !hasFindPrintf)('takes the update stamp first, and leaves the age out when it cannot tell', () => {
    const lists = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-lists-'));
    try {
      box.apt(`case " $* " in *" -s "*) printf 'Inst a [1] (2 x)\\n' ;; *) exit 7 ;; esac`);
      const file = path.join(lists, 'list');
      fs.writeFileSync(file, 'x');
      const monthAgo = Date.now() / 1000 - 30 * 24 * 3600;
      fs.utimesSync(file, monthAgo, monthAgo);
      fs.mkdirSync(path.join(lists, 'partial'));
      fs.utimesSync(path.join(lists, 'partial'), monthAgo, monthAgo);
      const stamp = path.join(lists, 'update-success-stamp');
      fs.writeFileSync(stamp, '');
      const twoHoursAgo = Date.now() / 1000 - 2 * 3600;
      fs.utimesSync(stamp, twoHoursAgo, twoHoursAgo);
      const j = json(box.run(read('check.sh'), { BOSUN_APT_LISTS: lists, BOSUN_APT_STAMP: stamp }));
      expect(j.listAgeHours).toBeGreaterThanOrEqual(1);
      expect(j.listAgeHours).toBeLessThanOrEqual(3);

      const unknown = json(box.run(read('check.sh'), { BOSUN_APT_LISTS: path.join(lists, 'nope'), BOSUN_APT_STAMP: path.join(lists, 'nope2') }));
      expect(unknown.listAgeHours).toBeUndefined();
      expect(unknown.listAgeNote).toBeUndefined();
      expect(unknown.updatesAvailable).toBe(1);
    } finally { fs.rmSync(lists, { recursive: true, force: true }); }
  });

  it.skipIf(!hasAwk || !hasFindPrintf)('never shows the age note next to a refresh that worked', () => {
    const lists = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-lists-'));
    try {
      box.sudoOk();
      box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) exit 7 ;;
esac`);
      const stamp = path.join(lists, 'stamp');
      fs.writeFileSync(stamp, '');
      const tenDaysAgo = Date.now() / 1000 - 10 * 24 * 3600;
      fs.utimesSync(stamp, tenDaysAgo, tenDaysAgo);
      const env = { BOSUN_APT_LISTS: lists, BOSUN_APT_STAMP: stamp };
      // the same old stamp: the note the check shows by itself, and none next to a refresh that worked
      const stale = json(box.run(read('check.sh'), env));
      expect(stale.listAgeNote).toBe('The package list is 10 days old. Check for updates to refresh it.');
      const refreshed = json(box.run(read('check.sh'), env, { refresh: 'true' }));
      expect(refreshed.refreshError).toBeUndefined();
      expect(refreshed.listAgeHours).toBe(0);
      expect(refreshed.listAgeNote).toBeUndefined();
    } finally { fs.rmSync(lists, { recursive: true, force: true }); }
  });
});

describe('OS Update Check, Linux install script', () => {
  const out = (s: string) => s.split('\n').filter(Boolean);
  let box: ReturnType<typeof fakeBin>;
  beforeEach(() => { box = fakeBin(); });
  afterEach(() => { box.done(); });

  it.skipIf(!hasSh)('refreshes the package list first, then counts, then upgrades: order and exact arguments', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://deb.debian.org/debian trixie InRelease\\nReading package lists... Done\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\nInst b [1] (2 x)\\n' ;;
  *) printf 'Unpacking a [1] (2 x)\\nSetting up a (2) ...\\nSetting up b (2) ...\\n' ;;
esac`);
    const r = box.run(read('install.sh'));
    expect(r.status).toBe(0);
    expect(box.aptCalls()).toEqual([
      APT_UPDATE,
      'apt-get -s -o Debug::NoLocking=1 upgrade',
      'apt-get -y -o Dpkg::Options::=--force-confold -o DPkg::Lock::Timeout=120 upgrade',
    ]);
    const p = parseScriptOutput(r.stdout);
    expect(p.steps).toEqual(['Refreshing the package list', 'Installing updates with apt']);
    expect(p.progress).toEqual({ done: 2, total: 2, percent: 100 });
    expect(p.done).toBe('Updates installed');
    expect(p.error).toBeNull();
    // apt's own output is in the job log, not only the PROGRESS lines
    expect(out(r.stdout)).toContain('Reading package lists... Done');
    expect(out(r.stdout)).toContain('Setting up a (2) ...');
  });

  it.skipIf(!hasSh)('a stale list is fixed by the refresh: the count is taken after it', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n'; : > "$BOSUN_TEST_REFRESHED" ;;
  *" -s "*) if [ -f "$BOSUN_TEST_REFRESHED" ]; then printf 'Inst a [1] (2 x)\\nInst b [1] (2 x)\\n'; fi ;;
  *) printf 'Setting up a (2) ...\\nSetting up b (2) ...\\n' ;;
esac`);
    const r = box.run(read('install.sh'), { BOSUN_TEST_REFRESHED: path.join(box.bin, 'refreshed') });
    const p = parseScriptOutput(r.stdout);
    expect(p.progress).toEqual({ done: 2, total: 2, percent: 100 });
    expect(p.done).toBe('Updates installed');
  });

  it.skipIf(!hasSh)("says a failed refresh in the log with apt's own line, and still installs", () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Err:1 http://repo.example/x stable InRelease\\nE: Failed to fetch http://repo.example/x 404  Not Found\\n' >&2; exit 100 ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'Setting up a (2) ...\\n' ;;
esac`);
    const r = box.run(read('install.sh'));
    expect(out(r.stdout)).toContain('The package list could not be refreshed; the update list below may be out of date');
    expect(out(r.stdout)).toContain('E: Failed to fetch http://repo.example/x 404  Not Found');
    const p = parseScriptOutput(r.stdout);
    expect(p.done).toBe('Updates installed');
    expect(p.error).toBeNull();
    expect(box.aptCalls()).toHaveLength(3);
  });

  it.skipIf(!hasSh)('a failed refresh with nothing pending is an ERROR, never "up to date"', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'E: Failed to fetch http://repo.example/x 404  Not Found\\n' >&2; exit 100 ;;
  *" -s "*) : ;;
  *) printf 'the upgrade must not run\\n' ;;
esac`);
    const p = parseScriptOutput(box.run(read('install.sh')).stdout);
    expect(p.done).toBeNull();
    expect(p.error).toMatch(/The package list could not be refreshed/);
    expect(p.error).toMatch(/404/);
    expect(box.aptCalls()).toHaveLength(2);
  });

  it.skipIf(!hasSh)('says "Already up to date" only after a good refresh with nothing pending', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) : ;;
  *) printf 'the upgrade must not run\\n' ;;
esac`);
    const p = parseScriptOutput(box.run(read('install.sh')).stdout);
    expect(p.done).toBe('Already up to date');
    expect(p.error).toBeNull();
    expect(box.aptCalls()).toHaveLength(2);
  });

  it.skipIf(!hasSh)('waits while the package list lock is held, then refreshes and installs', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) if [ -f "$BOSUN_TEST_LOCK" ]; then printf 'Hit:1 http://x InRelease\\n'; else : > "$BOSUN_TEST_LOCK"; printf 'E: Could not get lock /var/lib/apt/lists/lock. It is held by process 42 (apt-get)\\nE: Unable to lock directory /var/lib/apt/lists/\\n' >&2; exit 100; fi ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'Setting up a (2) ...\\n' ;;
esac`);
    const r = box.run(read('install.sh'), { BOSUN_TEST_LOCK: path.join(box.bin, 'lock'), BOSUN_UPDATES_RETRY_SEC: '1' });
    expect(out(r.stdout)).toContain('Another package manager is using the package list; waiting');
    expect(parseScriptOutput(r.stdout).done).toBe('Updates installed');
    expect(box.aptCalls().filter(c => c.endsWith(' update'))).toHaveLength(2);
  });

  it.skipIf(!hasSh)('gives up on a list lock that is never released, and says who holds it', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'E: Could not get lock /var/lib/apt/lists/lock. It is held by process 42 (apt-get)\\nE: Unable to lock directory /var/lib/apt/lists/\\n' >&2; exit 100 ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 42 (apt-get)\\n' >&2; exit 100 ;;
esac`);
    const r = box.run(read('install.sh'), { BOSUN_UPDATES_LOCK_WAIT: '1', BOSUN_UPDATES_RETRY_SEC: '1' });
    const p = parseScriptOutput(r.stdout);
    expect(p.error).toMatch(/^Another package manager is running \(the package lock is held\)/);
    expect(p.error).toMatch(/lock-frontend/);
    expect(box.aptCalls().filter(c => c.endsWith(' update'))).toHaveLength(2);
    expect(box.aptCalls().filter(c => c.startsWith('apt-get -y'))).toHaveLength(1);
  });

  it.skipIf(!hasSh)('says that a download failed, with the version the mirror no longer has', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'E: Failed to fetch http://repo.example/a_2_amd64.deb 404  Not Found [IP: 1.2.3.4 80]\\n' >&2; exit 100 ;;
esac`);
    const p = parseScriptOutput(box.run(read('install.sh')).stdout);
    expect(p.error).toMatch(/^A package download failed: E: Failed to fetch /);
    expect(p.error).toMatch(/404  Not Found/);
    expect(p.done).toBeNull();
  });

  it.skipIf(!hasSh)('says that the disk is full', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'dpkg: error: failed to write status database record: No space left on device\\n' >&2; exit 2 ;;
esac`);
    expect(parseScriptOutput(box.run(read('install.sh')).stdout).error).toMatch(/^Not enough disk space: .*No space left on device/);
  });

  it.skipIf(!hasSh)('says that dpkg was interrupted, names the fix and never runs it', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf "E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a' to correct the problem.\\n" >&2; exit 100 ;;
esac`);
    const p = parseScriptOutput(box.run(read('install.sh')).stdout);
    expect(p.error).toBe('dpkg was interrupted; run sudo dpkg --configure -a first, then install again');
    expect(box.calls().some(c => c.startsWith('dpkg '))).toBe(false);
  });

  it.skipIf(!hasSh)('explains a missing passwordless sudo', () => {
    box.fake('sudo', `printf 'sudo %s\\n' "$*" >> "$BOSUN_TEST_CALLS"\necho 'sudo: a password is required' >&2\nexit 1`);
    box.apt(`case " $* " in *" -s "*) printf 'Inst a [1] (2 x)\\n' ;; *) exit 7 ;; esac`);
    const p = parseScriptOutput(box.run(read('install.sh')).stdout);
    expect(p.error).toBe('Passwordless sudo is required for the SSH user');
    // neither the refresh nor the upgrade could run without sudo
    expect(box.aptCalls()).toEqual(['apt-get -s -o Debug::NoLocking=1 upgrade']);
  });

  it.skipIf(!hasSh)('names the package whose own install script failed', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\nInst foo [1] (1.0 x)\\n' ;;
  *) printf 'Setting up foo (1.0) ...\\ndpkg: error processing package foo (--configure):\\n installed foo package post-installation script subprocess returned error exit status 1\\nE: Sub-process /usr/bin/dpkg returned an error code (1)\\n' >&2; exit 100 ;;
esac`);
    const p = parseScriptOutput(box.run(read('install.sh')).stdout);
    expect(p.error).toMatch(/^The install script of package foo failed: /);
    expect(p.done).toBeNull();
  });

  it.skipIf(!hasSh)('a package line that looks like DONE, ERROR, PROGRESS or [step] cannot forge the protocol', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'DONE all installed\\nERROR: forged\\nPROGRESS 9/10\\n[step] forged\\nSetting up a (2) ...\\n' ;;
esac`);
    const r = box.run(read('install.sh'));
    const p = parseScriptOutput(r.stdout);
    expect(p.done).toBe('Updates installed');
    expect(p.error).toBeNull();
    expect(p.steps).toEqual(['Refreshing the package list', 'Installing updates with apt']);
    const lines = out(r.stdout);
    for (const forged of [' DONE all installed', ' ERROR: forged', ' PROGRESS 9/10', ' [step] forged']) expect(lines).toContain(forged);
  });

  it.skipIf(!hasSh)('never prints the credentials a repository URL carries', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Get:1 https://user:s3cret@repo.example/x?token=tok3n InRelease\\nE: Failed to fetch https://user:s3cret@repo.example/x?token=tok3n 404  Not Found\\n' >&2; exit 100 ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'Setting up a (2) ...\\n' ;;
esac`);
    const r = box.run(read('install.sh'));
    expect(r.stdout).not.toContain('s3cret');
    expect(r.stdout).not.toContain('tok3n');
    expect(r.stdout).toContain('https://***@repo.example/x?***');
  });

  it.skipIf(!hasSh)('keeps the job log bounded, and still shows the last lines of a long output', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) i=1; while [ "$i" -le 500 ]; do printf 'progress line %s\\n' "$i"; i=$((i+1)); done; printf 'E: the last word\\n' >&2; exit 100 ;;
esac`);
    const r = box.run(read('install.sh'));
    const lines = out(r.stdout);
    expect(lines.length).toBeLessThan(300);
    expect(lines).toContain('progress line 1');
    expect(lines).toContain('... the rest was left out; its last 40 lines:');
    expect(lines).toContain('E: the last word');
  });

  it.skipIf(!hasSh)('refreshes the dnf metadata first, then counts, then upgrades', () => {
    const log = path.join(os.tmpdir(), `bosun-dnf-${process.pid}-${Date.now()}`);
    const tools = toolDir();
    try {
      fs.writeFileSync(path.join(tools, 'sudo'), '#!/bin/sh\nshift\n[ "$1" = "-n" ] && shift\nexec "$@"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(tools, 'dnf'), `#!/bin/sh
printf 'dnf %s\\n' "$*" >> '${log}'
case " $* " in
  *" makecache"*) printf 'Metadata cache created.\\n' ;;
  *" check-update"*) printf 'kernel.x86_64  6.8.1-1.fc40  updates\\n' ;;
  *) printf 'Upgrading kernel\\n' ;;
esac
`, { mode: 0o755 });
      const r = runWithOnly(tools, read('install.sh'));
      expect(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)).toEqual([
        'dnf -q --refresh makecache', 'dnf -q check-update', 'dnf -y upgrade',
      ]);
      const p = parseScriptOutput(r.stdout);
      expect(p.steps).toEqual(['Refreshing the package list', 'Installing updates with dnf']);
      expect(p.done).toBe('Updates installed');
    } finally { fs.rmSync(tools, { recursive: true, force: true }); fs.rmSync(log, { force: true }); }
  });

  it.skipIf(!hasSh)('refreshes the yum metadata first, then counts, then updates', () => {
    const log = path.join(os.tmpdir(), `bosun-yum-${process.pid}-${Date.now()}`);
    const tools = toolDir();
    try {
      fs.writeFileSync(path.join(tools, 'sudo'), '#!/bin/sh\nshift\n[ "$1" = "-n" ] && shift\nexec "$@"\n', { mode: 0o755 });
      fs.writeFileSync(path.join(tools, 'yum'), `#!/bin/sh
printf 'yum %s\\n' "$*" >> '${log}'
case " $* " in
  *" clean expire-cache"*) printf 'Cleaning repos\\n' ;;
  *" check-update"*) printf 'kernel.x86_64  6.8.1-1.fc40  updates\\n' ;;
  *) printf 'Updating kernel\\n' ;;
esac
`, { mode: 0o755 });
      const r = runWithOnly(tools, read('install.sh'));
      expect(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)).toEqual([
        'yum -q clean expire-cache', 'yum -q check-update', 'yum -y update',
      ]);
      expect(parseScriptOutput(r.stdout).done).toBe('Updates installed');
    } finally { fs.rmSync(tools, { recursive: true, force: true }); fs.rmSync(log, { force: true }); }
  });

  it.skipIf(!hasSh)('says so when there is no supported package manager', () => {
    const tools = toolDir();
    try {
      const r = runWithOnly(tools, read('install.sh'));
      expect(out(r.stdout)).toEqual(['ERROR: No supported package manager was found (apt, dnf or yum)']);
    } finally { fs.rmSync(tools, { recursive: true, force: true }); }
  });

  it.skipIf(!hasSh)('a refresh that only warned is a failure, and nothing pending is then an ERROR', () => {
    // apt 2.8 without network exits 0 after "W: Failed to fetch ... Temporary failure resolving" and no index at all: the
    // list was not refreshed, so an empty list must not read "Already up to date".
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'W: Failed to fetch http://archive.ubuntu.com/ubuntu/dists/noble/InRelease  Temporary failure resolving\\nW: Some index files failed to download. They have been ignored, or old ones used instead.\\n' >&2; exit 0 ;;
  *" -s "*) : ;;
  *) printf 'the upgrade must not run\\n' ;;
esac`);
    const r = box.run(read('install.sh'));
    const p = parseScriptOutput(r.stdout);
    expect(p.done).toBeNull();
    expect(p.error).toMatch(/The package list could not be refreshed, so an empty list is not up to date/);
    expect(p.error).toMatch(/Some index files failed to download/);
    expect(box.aptCalls()).toHaveLength(2);
  });

  it.skipIf(!hasSh)('those warnings do not block the upgrade', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'W: Failed to fetch http://archive.ubuntu.com/ubuntu/dists/noble/InRelease  Temporary failure resolving\\nW: Some index files failed to download. They have been ignored, or old ones used instead.\\n' >&2; exit 0 ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'Setting up a (2) ...\\n' ;;
esac`);
    const r = box.run(read('install.sh'));
    expect(out(r.stdout)).toContain('The package list could not be refreshed; the update list below may be out of date');
    expect(out(r.stdout)).toContain('W: Some index files failed to download. They have been ignored, or old ones used instead.');
    expect(parseScriptOutput(r.stdout).done).toBe('Updates installed');
    expect(box.aptCalls()).toHaveLength(3);
  });

  it.skipIf(!hasSh)('a sudo hostname warning is neither a passwordless sudo problem nor the download reason', () => {
    // sudo also warns "unable to resolve host NAME: Temporary failure in name resolution" on a host whose name is not in
    // /etc/hosts; that must not hide the real failure of the step.
    box.fake('sudo', `printf 'sudo %s\\n' "$*" >> "$BOSUN_TEST_CALLS"\nprintf 'sudo: unable to resolve host build-01: Temporary failure in name resolution\\n' >&2\nshift\n[ "$1" = "-n" ] && shift\nexec "$@"`);
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'E: Failed to fetch http://repo.example/a_2_amd64.deb 404  Not Found\\n' >&2; exit 100 ;;
esac`);
    const p = parseScriptOutput(box.run(read('install.sh')).stdout);
    expect(p.error).toMatch(/^A package download failed: E: Failed to fetch /);
    expect(p.error).toMatch(/404  Not Found/);
    expect(p.error).not.toMatch(/sudo|password|name resolution/);
  });

  it.skipIf(!hasSh)('names a sudo line that really means sudo could not run the command', () => {
    box.fake('sudo', `printf 'sudo %s\\n' "$*" >> "$BOSUN_TEST_CALLS"\necho 'build-01 : user is not in the sudoers file.  This incident will be reported.' >&2\nexit 1`);
    box.apt(`case " $* " in *" -s "*) printf 'Inst a [1] (2 x)\\n' ;; *) exit 7 ;; esac`);
    expect(parseScriptOutput(box.run(read('install.sh')).stdout).error).toBe('Passwordless sudo is required for the SSH user');
  });

  it.skipIf(!hasSh)('ends with an ERROR when it cannot make a private temporary folder', () => {
    // The invocation writes the script body with a plain `mktemp` first, so only the folder variant (`mktemp -d`) fails.
    const real = spawnSync('sh', ['-c', 'command -v mktemp'], { encoding: 'utf8' }).stdout.trim();
    const tools = toolDir();
    try {
      fs.rmSync(path.join(tools, 'mktemp'), { force: true });
      fs.writeFileSync(path.join(tools, 'mktemp'), `#!/bin/sh
case " $* " in
  *" -d "*) printf 'mktemp: failed to create directory via template\\n' >&2; exit 1 ;;
esac
exec '${real}' "$@"
`, { mode: 0o755 });
      const r = runWithOnly(tools, read('install.sh'));
      expect(out(r.stdout)).toEqual(['ERROR: Cannot write to a temporary folder']);
    } finally { fs.rmSync(tools, { recursive: true, force: true }); }
  });

  it('never falls back to a predictable temp folder, never sources its state, and keeps the folder private', () => {
    // the script runs with passwordless sudo: a fixed /tmp name could be prepared by another local user
    expect(read('install.sh')).not.toMatch(/bosun-updates-\$\$|\/tmp\/bosun/);
    expect(read('install.sh')).not.toMatch(/\.\s+"\$work\/status"/);
    // sudo passes a stricter umask on: files that package installers create would become unreadable for other users
    for (const f of ['install.sh', 'check.sh']) expect(read(f)).not.toMatch(/^\s*umask /m);
    expect(read('install.sh')).toMatch(/read -r rc locks warns shown kept < "\$work\/status"/);
  });

  it.skipIf(!hasSh || !hasDash)('runs under dash (POSIX sh), not only under the sh of this host', () => {
    box.sudoOk();
    box.apt(`case " $* " in
  *" update "*) printf 'Hit:1 http://x InRelease\\n' ;;
  *" -s "*) printf 'Inst a [1] (2 x)\\n' ;;
  *) printf 'Setting up a (2) ...\\n' ;;
esac`);
    const inv = buildScriptInvocation('linux', read('install.sh'), {});
    const r = spawnSync('dash', ['-c', `PATH='${box.bin.replace(/\\/g, '/')}':"$PATH" ${inv.command}`], {
      input: inv.stdin, encoding: 'utf8', env: { ...process.env, BOSUN_TEST_CALLS: box.log },
    });
    const p = parseScriptOutput(r.stdout);
    expect(p.done).toBe('Updates installed');
    expect(p.error).toBeNull();
  });
});

describe('OS Update Check, Linux scripts are plain POSIX sh', () => {
  it.skipIf(!hasSh)('check.sh and install.sh pass sh -n, and dash -n where dash is installed', () => {
    for (const name of ['check.sh', 'install.sh']) {
      const file = path.join(dir, name);
      expect(spawnSync('sh', ['-n', file]).status, file).toBe(0);
      if (hasDash) expect(spawnSync('dash', ['-n', file]).status, file).toBe(0);
    }
  });
});

describe('OS Update Check, Unraid check script', () => {
  let bin = '';
  let home = '';
  const curlBody = `for a in "$@"; do
  case "$a" in http*) printf '%s' "$a" > "$BOSUN_FAKE_URL_FILE" ;; esac
done
cat "$BOSUN_FAKE_RESPONSE"`;
  const pluginBody = `printf '%s\\n' "\${BOSUN_FAKE_BRANCH:-stable}"`;
  const fake = (name: string, body: string) => { fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); };
  const setResponse = (json: unknown) => fs.writeFileSync(path.join(home, 'response.json'), JSON.stringify(json));
  const setResponseText = (text: string) => fs.writeFileSync(path.join(home, 'response.json'), text);
  const defaults = () => ({
    BOSUN_UNRAID_VERSION_FILE: path.join(home, 'version'),
    BOSUN_UNRAID_README: path.join(home, 'readme'),
    BOSUN_UNRAID_CHANGES: path.join(home, 'changes'),
    BOSUN_UNRAID_PLG: path.join(home, 'unRAIDServer.plg'),
    BOSUN_UNRAID_RELEASES_URL: 'https://releases.unraid.net/os',
    BOSUN_UNRAID_PLUGIN_BIN: 'plugin',
    BOSUN_FAKE_RESPONSE: path.join(home, 'response.json'),
    BOSUN_FAKE_URL_FILE: path.join(home, 'url'),
    BOSUN_FAKE_BRANCH: 'stable',
  });
  const run = (env: Record<string, string> = {}) => {
    const r = runWith(bin, read('check-unraid.sh'), { ...defaults(), ...env }, 'unraid');
    return { ...r, json: r.stdout.trim() ? JSON.parse(r.stdout) : null };
  };
  const write = (name: string, text: string) => fs.writeFileSync(path.join(home, name), text);

  beforeAll(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-unraid-bin-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-unraid-'));
    getAdapter('unraid'); // publishes the unraid -> linux chain for scriptFileFor and the Unraid adapter
  });
  afterAll(() => {
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    clearAdapterCache();
    clearOsPackagesCache();
  });
  beforeEach(() => {
    write('version', 'version="7.4.1"\n');
    write('readme', '**Unraid OS**\n');
    write('changes', '# Version 7.4.1 2026-11-20\n');
    setResponse({ version: '7.4.1', isNewer: false, isEligible: true });
    fake('curl', curlBody);
    fake('plugin', pluginBody);
  });

  it.skipIf(!hasSh)('reports the running and latest version when up to date', () => {
    setResponse({ version: '7.4.1', isNewer: false, changelogPretty: 'https://docs.unraid.net/x/', isEligible: true });
    const { json } = run();
    expect(json).toMatchObject({
      manager: 'unraid', updatesAvailable: 0, securityUpdates: 0, supported: true,
      rebootRequired: false, osVersion: '7.4.1', latestVersion: '7.4.1', packages: [],
    });
  });

  it.skipIf(!hasSh)('reports one Unraid OS update, its changelog and eligibility', () => {
    setResponse({ version: '7.4.2', isNewer: true, changelogPretty: 'https://docs.unraid.net/x/', isEligible: true });
    const { json } = run();
    expect(json).toMatchObject({ updatesAvailable: 1, securityUpdates: 0, eligible: true, changelog: 'https://docs.unraid.net/x/' });
    expect(json.packages).toEqual([{ name: 'Unraid OS', current_version: '7.4.1', new_version: '7.4.2', is_security: false }]);

    setResponse({ version: '7.4.2', isNewer: true, changelogPretty: 'http://insecure.example/x', isEligible: false });
    const second = run().json;
    expect(second.changelog).toBe('');
    expect(second.eligible).toBe(false);
  });

  it.skipIf(!hasSh)('reports an unreadable version file as an error, not as an up-to-date host', () => {
    const r = run({ BOSUN_UNRAID_VERSION_FILE: path.join(home, 'missing') });
    expect(r.status).toBe(0);
    expect(r.json).toMatchObject({ manager: 'unraid', updatesAvailable: 0, supported: true });
    expect(r.json.error).toMatch(/Could not read/);
  });

  it.skipIf(!hasSh)('reports an unreachable endpoint and a non-JSON answer as errors, and exits 0', () => {
    fake('curl', 'exit 22');
    const failed = run();
    expect(failed.status).toBe(0);
    expect(failed.json).toMatchObject({ manager: 'unraid', updatesAvailable: 0, error: 'Could not reach releases.unraid.net' });

    fake('curl', curlBody);
    setResponseText('not json');
    const garbage = run();
    expect(garbage.status).toBe(0);
    expect(garbage.json.error).toMatch(/Unexpected answer from releases.unraid.net/);
  });

  it.skipIf(!hasSh)('reports a pending update or downgrade from the README marker and changes.txt', () => {
    write('readme', '**REBOOT REQUIRED\n');
    write('changes', '# Version 7.4.2 2026-11-20\n');
    expect(run().json).toMatchObject({ rebootRequired: true, rebootReason: 'update' });

    write('readme', '**DOWNGRADE\n');
    write('changes', '# Version 7.4.0 2026-11-20\n');
    expect(run().json).toMatchObject({ rebootRequired: true, rebootReason: 'downgrade' });

    write('readme', '**REBOOT REQUIRED\n');
    write('changes', '# Version 7.4.1 2026-11-20\n');
    expect(run().json).toMatchObject({ rebootRequired: false, rebootReason: '' });

    write('readme', '**Unraid OS**\n');
    write('changes', '# Version 7.4.2 2026-11-20\n');
    expect(run().json).toMatchObject({ rebootRequired: false, rebootReason: '' });
  });

  it.skipIf(!hasSh)('asks the chosen branch and sends only branch and current_version', () => {
    fake('plugin', `printf '%s\\n' next`);
    run();
    const url = new URL(fs.readFileSync(path.join(home, 'url'), 'utf8'));
    expect(url.origin + url.pathname).toBe('https://releases.unraid.net/os');
    expect(url.searchParams.get('branch')).toBe('next');
    expect(url.searchParams.get('current_version')).toBe('7.4.1');
    expect(Array.from(url.searchParams.keys()).sort()).toEqual(['branch', 'current_version']);

    fake('plugin', `printf '%s\\n' Beta1`);
    run();
    expect(new URL(fs.readFileSync(path.join(home, 'url'), 'utf8')).searchParams.get('branch')).toBe('stable');
  });

});

describe('OS Update Check, Unraid install script', () => {
  let bin = '';
  let home = '';
  let boot = '';
  const target = '7.4.2';
  // A real array without parity: the two empty parity slots make mdNumDisabled and mdNumInvalid read 2.
  const healthyVar = 'mdState="STARTED"\nmdNumDisabled="2"\nmdNumInvalid="2"\nmdNumMissing="0"\nmdResync="0"\nfsProgress=""\n';

  const disk = (idx: number, name: string, type: string, device: string, status: string) =>
    `["${name}"]\nidx="${idx}"\nname="${name}"\ndevice="${device}"\nid="${device ? 'ID' + idx : ''}"\nstatus="${status}"\ntype="${type}"\n`;
  const healthyDisks = [
    disk(0, 'parity', 'Parity', '', 'DISK_NP_DSBL'),
    disk(1, 'disk1', 'Data', 'vdb', 'DISK_OK'),
    disk(2, 'disk2', 'Data', 'vdc', 'DISK_OK'),
    disk(29, 'parity2', 'Parity', '', 'DISK_NP_DSBL'),
    disk(30, 'flash', 'Flash', 'sda', 'DISK_OK'),
  ].join('');


  const plgText = (version: string, category = 'stable') =>
    `<!ENTITY version "${version}">\n<!ENTITY category "${category}">\n`;
  const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
  // A real entry from https://releases.unraid.net/json?includePublic=1, with the same field names and shapes.
  const releaseEntry = (over: Record<string, unknown> = {}) => {
    const version = String(over.version ?? target);
    return {
      version,
      name: `Unraid ${version}`,
      basefile: `unRAIDServer-${version}-x86_64.zip`,
      date: '2026-12-01',
      url: `https://releases.unraid.net/dl/stable/${version}/abc/unRAIDServer-${version}-x86_64.zip?utm_source=docs`,
      md5: 'd41d8cd98f00b204e9800998ecf8427e',
      size: '1261159679',
      sha256: 'a'.repeat(64),
      plugin_url: `https://releases.unraid.net/dl/stable/${version}/abc/unRAIDServer.plg?utm_source=docs`,
      plugin_sha256: sha256(plgText(version)),
      public: true,
      published: true,
      tags: ['featured'],
      ...over,
    };
  };

  const curlBody = `url=''
out=''
fmt=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w) fmt="$2"; shift 2 ;;
    -m|--max-time|--proto-redir) shift 2 ;;
    -*) shift ;;
    http*) url="$1"; shift ;;
    *) shift ;;
  esac
done
printf '%s' "$url" > "$BOSUN_FAKE_URL_FILE"
case "$url" in
  *"/json"*)
    if [ "\${BOSUN_FAKE_RELEASES_MISSING:-0}" = 1 ]; then exit 22; fi
    cat "$BOSUN_FAKE_RELEASES" ;;
  *"/os"*)
    cat "$BOSUN_FAKE_RESPONSE" ;;
  *)
    if [ "\${BOSUN_FAKE_PLG_DOWNLOAD_MISSING:-0}" = 1 ]; then exit 22; fi
    if [ -n "$out" ]; then cat "$BOSUN_FAKE_PLG_DOWNLOAD" > "$out"; else cat "$BOSUN_FAKE_PLG_DOWNLOAD"; fi
    if [ -n "$fmt" ]; then printf '%s' "\${BOSUN_FAKE_EFFECTIVE_URL:-$url}"; fi ;;
esac`;

  const pluginBody = `
printf '%s\\n' "$*" >> "$BOSUN_FAKE_CALLS"
writes() {
  t="$1"
  if [ "\${BOSUN_FAKE_NO_WRITES:-0}" = 1 ]; then return 0; fi
  if [ "\${BOSUN_FAKE_NO_MARKER:-0}" != 1 ]; then printf '**REBOOT REQUIRED\\n' > "$BOSUN_FAKE_README"; fi
  if [ "\${BOSUN_FAKE_NO_CHANGES:-0}" != 1 ]; then printf '# Version %s 2026-12-11\\n' "\${BOSUN_FAKE_CHANGES_VERSION:-$t}" > "$BOSUN_FAKE_CHANGES"; fi
  if [ "\${BOSUN_FAKE_NO_PREVIOUS:-0}" != 1 ]; then mkdir -p "$BOSUN_FAKE_BOOT/previous"; printf 'old\\n' > "$BOSUN_FAKE_BOOT/previous/bzroot"; fi
  if [ "\${BOSUN_FAKE_NO_SHA:-0}" != 1 ]; then
    if [ "\${BOSUN_FAKE_NO_DATA:-0}" != 1 ]; then printf 'new\\n' > "$BOSUN_FAKE_BOOT/bzroot"; fi
    if [ "\${BOSUN_FAKE_BAD_SHA:-0}" = 1 ]; then
      printf '0000000000000000000000000000000000000000000000000000000000000000\\n' > "$BOSUN_FAKE_BOOT/bzroot.sha256"
    elif [ "\${BOSUN_FAKE_NO_DATA:-0}" = 1 ]; then
      printf '1111111111111111111111111111111111111111111111111111111111111111\\n' > "$BOSUN_FAKE_BOOT/bzroot.sha256"
    else
      s=$(sha256sum "$BOSUN_FAKE_BOOT/bzroot" | awk '{print $1}')
      printf '%s\\n' "$s" > "$BOSUN_FAKE_BOOT/bzroot.sha256"
    fi
  fi
}
case "$1" in
  category)
    printf '%s\\n' "\${BOSUN_FAKE_BRANCH:-stable}"
    ;;
  check)
    mkdir -p "$(dirname "$BOSUN_FAKE_STAGED")" 2>/dev/null || true
    printf '<!ENTITY version "%s">\\n<!ENTITY category "%s">\\n' "\${BOSUN_FAKE_PLG_VERSION:-\${BOSUN_FAKE_TARGET}}" "\${BOSUN_FAKE_PLG_CATEGORY:-stable}" > "$BOSUN_FAKE_STAGED"
    ;;
  update)
    writes "$3"
    if [ "\${BOSUN_FAKE_UPDATE_EXIT:-0}" != 0 ]; then printf 'plugin: update failed\\n'; exit "\${BOSUN_FAKE_UPDATE_EXIT}"; fi
    if [ "\${BOSUN_FAKE_NO_SUCCESS:-0}" != 1 ]; then printf 'Update successful - PLEASE REBOOT YOUR SERVER\\n'; fi
    ;;
  install)
    printf '%s\\n' "\${2##*/}" > "$BOSUN_FAKE_INSTALL_NAME"
    if [ -n "\${BOSUN_FAKE_PLUGINS_DIR:-}" ]; then
      mkdir -p "$BOSUN_FAKE_PLUGINS_DIR"
      printf 'plg\\n' > "$BOSUN_FAKE_PLUGINS_DIR/unRAIDServer.plg"
      if [ -n "\${BOSUN_FAKE_STRAY_PLG:-}" ]; then printf 'stray\\n' > "$BOSUN_FAKE_PLUGINS_DIR/\${BOSUN_FAKE_STRAY_PLG}"; fi
    fi
    writes "$BOSUN_FAKE_TARGET"
    if [ "\${BOSUN_FAKE_INSTALL_EXIT:-0}" != 0 ]; then printf 'plugin: not installing older version\\n'; exit "\${BOSUN_FAKE_INSTALL_EXIT}"; fi
    if [ "\${BOSUN_FAKE_INSTALL_NO_SUCCESS:-0}" != 1 ]; then printf 'Update successful - PLEASE REBOOT YOUR SERVER\\nplugin: unRAIDServer.plg installed\\n'; fi
    ;;
esac
`;

  const fake = (name: string, body: string) => { fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); };
  const clearBin = () => { for (const f of fs.readdirSync(bin)) fs.rmSync(path.join(bin, f)); };
  const write = (name: string, text: string) => fs.writeFileSync(path.join(home, name), text);
  const setResponse = (json: unknown) => fs.writeFileSync(path.join(home, 'response.json'), JSON.stringify(json));
  const setReleases = (json: unknown) => fs.writeFileSync(path.join(home, 'releases.json'), JSON.stringify(json));
  const setDownload = (text: string) => fs.writeFileSync(path.join(home, 'download.plg'), text);
  const calls = () => {
    const f = path.join(home, 'calls');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  };
  const forbidden = () => {
    const f = path.join(home, 'forbidden');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  };
  const defaults = () => ({
    BOSUN_UNRAID_VERSION_FILE: path.join(home, 'version'),
    BOSUN_UNRAID_README: path.join(home, 'readme'),
    BOSUN_UNRAID_CHANGES: path.join(home, 'changes'),
    BOSUN_UNRAID_PLG: path.join(home, 'unRAIDServer.plg'),
    BOSUN_UNRAID_RELEASES_URL: 'https://releases.unraid.net/os',
    BOSUN_UNRAID_RELEASES_JSON_URL: 'https://releases.unraid.net/json?includePublic=1',
    BOSUN_UNRAID_FALLBACK_DIR: path.join(home, 'fallback'),
    BOSUN_UNRAID_PLUGINS_DIR: path.join(home, 'plugins'),
    BOSUN_UNRAID_PLUGIN_BIN: 'plugin',
    BOSUN_UNRAID_VAR_INI: path.join(home, 'var.ini'),
    BOSUN_UNRAID_DISKS_INI: path.join(home, 'disks.ini'),
    BOSUN_UNRAID_STAGED_PLG: path.join(home, 'staged.plg'),
    BOSUN_UNRAID_BOOT: boot,
    BOSUN_UNRAID_MOUNTS: path.join(home, 'mounts'),
    BOSUN_FAKE_RESPONSE: path.join(home, 'response.json'),
    BOSUN_FAKE_RELEASES: path.join(home, 'releases.json'),
    BOSUN_FAKE_PLG_DOWNLOAD: path.join(home, 'download.plg'),
    BOSUN_FAKE_URL_FILE: path.join(home, 'url'),
    BOSUN_FAKE_BRANCH: 'stable',
    BOSUN_FAKE_CALLS: path.join(home, 'calls'),
    BOSUN_FAKE_STAGED: path.join(home, 'staged.plg'),
    BOSUN_FAKE_BOOT: boot,
    BOSUN_FAKE_README: path.join(home, 'readme'),
    BOSUN_FAKE_CHANGES: path.join(home, 'changes'),
    BOSUN_FAKE_INSTALL_NAME: path.join(home, 'install-name'),
    BOSUN_FAKE_PLUGINS_DIR: path.join(home, 'plugins'),
    BOSUN_FAKE_FORBIDDEN: path.join(home, 'forbidden'),
  });
  const run = (params: Record<string, string> = {}, env: Record<string, string> = {}) => {
    const inv = buildScriptInvocation('unraid', read('install-unraid.sh'), params);
    const shell = spawnSync('sh', ['-c', 'command -v sh'], { encoding: 'utf8' }).stdout.trim() || 'sh';
    const withPath = `PATH='${bin.replace(/\\/g, '/')}':"$PATH" ${inv.command}`;
    return spawnSync(shell, ['-c', withPath], {
      input: inv.stdin, encoding: 'utf8',
      env: { ...process.env, ...defaults(), BOSUN_FAKE_TARGET: params.target ?? '', ...env },
    });
  };
  const lines = (out: string) => out.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  const errorLine = (r: { stdout: string }) => lines(r.stdout).find((l) => l.startsWith('ERROR:'));
  const expectRefusal = (r: { stdout: string }, re: RegExp) => {
    const line = errorLine(r);
    expect(line, r.stdout).toBeTruthy();
    expect(line).toMatch(re);
    expect(calls()).not.toMatch(/^update /m);
  };
  const expectCleanFailure = (r: { stdout: string }, re: RegExp) => {
    const last = lines(r.stdout).at(-1) ?? '';
    expect(last).toMatch(/^ERROR: the update did not finish cleanly/);
    expect(last).toMatch(re);
  };

  const resetState = () => {
    write('version', 'version="7.4.1"\n');
    write('readme', '**Unraid OS**\n');
    write('changes', '# Version 7.4.1 2026-11-20\n');
    write('var.ini', healthyVar);
    write('disks.ini', healthyDisks);
    write('mounts', `/dev/sda1 ${boot} ext4 rw,relatime 0 0\n`);
    setResponse({ version: target, isNewer: true, isEligible: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.mkdirSync(boot, { recursive: true });
    for (const f of ['calls', 'url', 'forbidden', 'releases.json', 'download.plg', 'install-name']) {
      fs.rmSync(path.join(home, f), { force: true });
    }
    for (const d of ['fallback', 'plugins']) fs.rmSync(path.join(home, d), { recursive: true, force: true });
  };

  const setup = () => {
    resetState();
    fake('id', 'printf "0\\n"');
    fake('pgrep', `printf '%s\\n' "$*" >> "$BOSUN_FAKE_CALLS"
case "$*" in
  *"dynamix.plugin.manager/scripts/plugin"*) exit "\${BOSUN_FAKE_PGREP_PLUGIN:-1}" ;;
  *"unzip .*unRAIDServer"*) exit "\${BOSUN_FAKE_PGREP_UNZIP:-1}" ;;
  *) exit 1 ;;
esac`);
    fake('df', `printf 'Filesystem 1B-blocks Used Available Capacity Mounted on\\n/dev/sda1 99999999999 0 %s 100 /boot\\n' "\${BOSUN_FAKE_FREE:-99999999999}"`);
    fake('curl', curlBody);
    fake('plugin', pluginBody);
    for (const name of ['reboot', 'shutdown', 'mdcmd', 'emcmd', 'docker']) {
      fake(name, 'printf "%s\\n" "$0 $*" >> "$BOSUN_FAKE_FORBIDDEN"');
    }
  };

  beforeAll(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-unraid-install-bin-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-unraid-install-'));
    boot = path.join(home, 'boot');
    getAdapter('unraid');
  });
  afterAll(() => {
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    clearAdapterCache();
    clearOsPackagesCache();
  });
  beforeEach(() => {
    clearBin();
    for (const f of ['calls', 'url', 'forbidden']) fs.rmSync(path.join(home, f), { force: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.mkdirSync(boot, { recursive: true });
    setup();
  });

  it.skipIf(!hasSh)('dry-run prints the command it would run and never calls plugin update', () => {
    const r = run({ target }, { BOSUN_UNRAID_DRY_RUN: '1' });
    expect(r.status).toBe(0);
    const out = lines(r.stdout);
    expect(out.join('\n')).toContain(`would run: plugin update unRAIDServer.plg ${target}`);
    expect(out.at(-1)).toMatch(/^DONE Dry run finished/);
    expect(calls()).toMatch(/^check /m);
    expect(calls()).not.toMatch(/^update /m);
  });

  it.skipIf(!hasSh)('refuses a missing or invalid target', () => {
    expectRefusal(run({}), /target version is missing or invalid/);
    expectRefusal(run({ target: 'latest' }), /target version is missing or invalid/);
  });

  it.skipIf(!hasSh)('refuses when the endpoint no longer says the release is newer', () => {
    setResponse({ version: target, isNewer: false, isEligible: true });
    expectRefusal(run({ target }), /no longer offers a newer release/);
  });

  it.skipIf(!hasSh)('refuses when the licence does not cover the release', () => {
    setResponse({ version: target, isNewer: true, isEligible: false });
    expectRefusal(run({ target }), /licence does not cover/);
  });

  it.skipIf(!hasSh)('refuses when the endpoint now offers another version', () => {
    setResponse({ version: '7.4.3', isNewer: true, isEligible: true });
    expectRefusal(run({ target }), /now offers 7\.4\.3, not 7\.4\.2/);
  });

  it.skipIf(!hasSh)('refuses when a restart is already pending', () => {
    write('readme', '**REBOOT REQUIRED\n');
    expectRefusal(run({ target }), /restart is already pending/);
  });

  it.skipIf(!hasSh)('accepts an array with no parity even though mdNumDisabled and mdNumInvalid read 2', () => {
    const r = run({ target }, { BOSUN_UNRAID_DRY_RUN: '1' });
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/array/i);
  });

  it.skipIf(!hasSh)('refuses an unhealthy or missing array disk', () => {
    write('disks.ini', healthyDisks.replace('status="DISK_OK"', 'status="DISK_DSBL"'));
    expectRefusal(run({ target }), /array disk is not healthy \(disk1=DISK_DSBL\)/);
    write('disks.ini', healthyDisks.replace('device="vdc"\nid="ID2"\nstatus="DISK_OK"', 'device="vdc"\nid="ID2"\nstatus="DISK_NP_MISSING"'));
    expectRefusal(run({ target }), /disk2=DISK_NP_MISSING/);
    write('var.ini', healthyVar.replace('mdNumMissing="0"', 'mdNumMissing="1"'));
    write('disks.ini', healthyDisks);
    expectRefusal(run({ target }), /mdNumMissing=1/);
    write('var.ini', healthyVar);
    fs.rmSync(path.join(home, 'disks.ini'));
    expectRefusal(run({ target }), /Could not read .*disks\.ini/);
  });

  it.skipIf(!hasSh)('refuses while a parity operation or a disk format is running', () => {
    write('var.ini', healthyVar.replace('mdResync="0"', 'mdResync="1"'));
    expectRefusal(run({ target }), /parity operation is running \(mdResync=1\)/);
    write('var.ini', healthyVar.replace('fsProgress=""', 'fsProgress="format"'));
    expectRefusal(run({ target }), /formatted or cleared \(fsProgress=format\)/);
  });

  it.skipIf(!hasSh)('refuses a flash drive that is not mounted read-write or has too little space', () => {
    write('mounts', `/dev/sda1 ${boot} ext4 ro,relatime 0 0\n`);
    expectRefusal(run({ target }), /not mounted read-write/);
    write('mounts', `/dev/sda1 ${boot} ext4 rw,relatime 0 0\n`);
    expectRefusal(run({ target }, { BOSUN_FAKE_FREE: '1000' }), /Only 1000 bytes are free/);
  });

  it.skipIf(!hasSh)('refuses while another plugin operation is running or an interrupted run left its folder', () => {
    expectRefusal(run({ target }, { BOSUN_FAKE_PGREP_UNZIP: '0' }), /Another Unraid plugin operation is running/);
    expect(calls()).toMatch(/^-f dynamix\.plugin\.manager\/scripts\/plugin$/m);
    expect(calls()).toMatch(/^-f unzip \.\*unRAIDServer$/m);
    const clean = run({ target }, { BOSUN_UNRAID_DRY_RUN: '1' });
    expect(lines(clean.stdout).at(-1)).toMatch(/^DONE Dry run finished/);
    fs.mkdirSync(path.join(boot, 'unRAIDServer'));
    expectRefusal(run({ target }), /unRAIDServer exists from an interrupted update/);
  });

  it.skipIf(!hasSh)('refuses without root, an Unraid version file or the plugin tool', () => {
    fake('id', 'printf "1000\\n"');
    expectRefusal(run({ target }), /must run as root/);
    fake('id', 'printf "0\\n"');
    expectRefusal(run({ target }, { BOSUN_UNRAID_VERSION_FILE: path.join(home, 'missing') }), /Could not read/);
    expectRefusal(run({ target }, { BOSUN_UNRAID_PLUGIN_BIN: 'no-such-plugin' }), /plugin tool was not found/);
  });

  it.skipIf(!hasSh)('refuses a stale staged plugin file when the release list cannot supply the target', () => {
    const r = run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' });
    expectRefusal(r, /names 7\.0\.1, not 7\.4\.2; nothing was installed/);
    expect(calls()).toMatch(/^check /m);
    expect(calls()).not.toMatch(/^install /m);
  });

  it.skipIf(!hasSh)('stops when the staged plugin file is for another branch', () => {
    expectRefusal(run({ target }, { BOSUN_FAKE_PLG_CATEGORY: 'next' }), /for the next branch, not stable/);
  });

  it.skipIf(!hasSh)('installs the confirmed release and verifies the flash drive', () => {
    const r = run({ target });
    expect(r.status).toBe(0);
    expect(lines(r.stdout).at(-1)).toBe(
      `DONE Unraid ${target} is installed on the flash drive. Restart the server to finish; the running system is still 7.4.1.`,
    );
    expect(calls()).toMatch(/^update unRAIDServer\.plg 7\.4\.2$/m);
    expect(fs.readFileSync(path.join(home, 'readme'), 'utf8').split('\n')[0]).toBe('**REBOOT REQUIRED');
    expect(fs.existsSync(path.join(boot, 'previous', 'bzroot'))).toBe(true);
    expect(fs.readFileSync(path.join(boot, 'bzroot.sha256'), 'utf8')).toMatch(/^[0-9a-f]{64}\n$/);
  });

  it.skipIf(!hasSh)('leaves the primary path alone and never fetches the release list when the staged file names the target', () => {
    const r = run({ target }, { BOSUN_FAKE_RELEASES_MISSING: '1' });
    expect(lines(r.stdout).at(-1)).toMatch(/^DONE Unraid/);
    expect(calls()).toMatch(/^update unRAIDServer\.plg 7\.4\.2$/m);
    expect(calls()).not.toMatch(/^install /m);
    expect(fs.readFileSync(path.join(home, 'url'), 'utf8')).toContain('/os');
  });

  it.skipIf(!hasSh)('uses the versioned plugin file when Unraid stages a stale version', () => {
    const plg = plgText(target);
    setDownload(plg);
    setReleases([releaseEntry({ version: '7.0.1' }), releaseEntry({ version: target, plugin_sha256: sha256(plg) })]);
    const r = run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' });
    expect(r.status).toBe(0);
    const out = lines(r.stdout);
    expect(out.join('\n')).toContain(
      `[step] Unraid's installed plugin file points at a stale URL (names 7.0.1); using the versioned plugin file Limetech publishes for ${target} (sha256 checked)`,
    );
    expect(out.at(-1)).toBe(
      `DONE Unraid ${target} is installed on the flash drive. Restart the server to finish; the running system is still 7.4.1.`,
    );
    expect(calls()).toMatch(/^install \/.*\/fallback\/unRAIDServer\.plg$/m);
    expect(calls()).not.toMatch(/^update /m);
    expect(fs.readFileSync(path.join(home, 'install-name'), 'utf8').trim()).toBe('unRAIDServer.plg');
    expect(fs.existsSync(path.join(home, 'fallback'))).toBe(false);
  });

  it.skipIf(!hasSh)('refuses the versioned plugin file when its sha256 does not match', () => {
    setDownload(plgText(target));
    setReleases([releaseEntry({ version: target, plugin_sha256: 'b'.repeat(64) })]);
    expectRefusal(run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' }), /failed its sha256 check/);
    expect(calls()).not.toMatch(/^install /m);
    expect(fs.existsSync(path.join(home, 'fallback'))).toBe(false);
  });

  it.skipIf(!hasSh)('refuses a release-list plugin URL outside Limetech\'s https hosts', () => {
    const bad = [
      'http://releases.unraid.net/dl/stable/7.4.2/abc/unRAIDServer.plg',
      'https://evil.example.com/dl/stable/7.4.2/abc/unRAIDServer.plg',
      'https://releases.unraid.net:8443/dl/stable/7.4.2/abc/unRAIDServer.plg',
      'https://user@releases.unraid.net/dl/stable/7.4.2/abc/unRAIDServer.plg',
      'https://releases.unraid.net/dl/stable/7.4.2/abc/unRAIDServer.zip',
      'https://releases.unraid.net.evil.com/dl/stable/7.4.2/abc/unRAIDServer.plg',
    ];
    for (const plugin_url of bad) {
      setup();
      setDownload(plgText(target));
      setReleases([releaseEntry({ version: target, plugin_url })]);
      expectRefusal(run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' }), /plugin URL is not an https URL on releases\.unraid\.net/);
      expect(calls()).not.toMatch(/^install /m);
    }
  });

  it.skipIf(!hasSh)('refuses when the download redirects away from the allowed hosts', () => {
    setDownload(plgText(target));
    setReleases([releaseEntry()]);
    expectRefusal(
      run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1', BOSUN_FAKE_EFFECTIVE_URL: 'https://evil.example.com/x/unRAIDServer.plg' }),
      /redirected to an untrusted URL/,
    );
    expect(calls()).not.toMatch(/^install /m);
    expect(fs.existsSync(path.join(home, 'fallback'))).toBe(false);
  });

  it.skipIf(!hasSh)('refuses when the release list is missing, invalid or lacks the target', () => {
    expectRefusal(
      run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1', BOSUN_FAKE_RELEASES_MISSING: '1' }),
      /could not fetch the release list/,
    );

    setup();
    setReleases([releaseEntry({ version: '7.0.1' })]);
    expectRefusal(run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' }), /does not offer Unraid 7\.4\.2/);

    setup();
    write('releases.json', 'not json');
    expectRefusal(run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' }), /does not offer Unraid 7\.4\.2/);

    setup();
    setReleases([releaseEntry({ version: target, public: false })]);
    expectRefusal(run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' }), /does not offer Unraid 7\.4\.2/);

    setup();
    setReleases([releaseEntry({ version: target, published: false })]);
    expectRefusal(run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' }), /does not offer Unraid 7\.4\.2/);
  });

  it.skipIf(!hasSh)('refuses a downloaded plugin file that names another version or branch', () => {
    setDownload(plgText('7.0.1'));
    setReleases([releaseEntry({ version: target, plugin_sha256: sha256(plgText('7.0.1')) })]);
    expectRefusal(run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' }), /downloaded plugin file names 7\.0\.1, not 7\.4\.2/);
    expect(calls()).not.toMatch(/^install /m);

    setup();
    setDownload(plgText(target, 'next'));
    setReleases([releaseEntry({ version: target, plugin_sha256: sha256(plgText(target, 'next')) })]);
    expectRefusal(run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1' }), /downloaded plugin file is for the next branch, not stable/);
    expect(calls()).not.toMatch(/^install /m);
  });

  it.skipIf(!hasSh)('reports a failing or refused plugin install and claims nothing', () => {
    setDownload(plgText(target));
    setReleases([releaseEntry()]);
    const failed = run({ target }, {
      BOSUN_FAKE_PLG_VERSION: '7.0.1', BOSUN_FAKE_NO_WRITES: '1', BOSUN_FAKE_INSTALL_EXIT: '1',
      BOSUN_FAKE_STRAY_PLG: 'bosun-unraid-7.4.2.plg',
    });
    expect(lines(failed.stdout).at(-1)).toMatch(/^ERROR: Unraid's plugin install failed \(exit 1\)/);
    expect(lines(failed.stdout).join('\n')).toContain('not installing older version');
    expect(calls()).toMatch(/^install /m);
    expect(fs.readFileSync(path.join(home, 'install-name'), 'utf8').trim()).toBe('unRAIDServer.plg');
    expect(fs.existsSync(path.join(home, 'plugins', 'bosun-unraid-7.4.2.plg'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'fallback'))).toBe(false);

    setup();
    setDownload(plgText(target));
    setReleases([releaseEntry()]);
    const noSuccess = run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1', BOSUN_FAKE_NO_WRITES: '1', BOSUN_FAKE_INSTALL_NO_SUCCESS: '1' });
    expect(lines(noSuccess.stdout).at(-1)).toMatch(/^ERROR: Unraid's plugin install did not report success/);
    expect(fs.existsSync(path.join(home, 'fallback'))).toBe(false);
  });

  it.skipIf(!hasSh)('dry-run on the fallback path prints the plan and downloads nothing', () => {
    setDownload(plgText(target));
    setReleases([releaseEntry()]);
    const r = run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1', BOSUN_UNRAID_DRY_RUN: '1' });
    expect(r.status).toBe(0);
    const out = lines(r.stdout);
    expect(out.join('\n')).toContain(`would run: plugin install ${path.join(home, 'fallback', 'unRAIDServer.plg')}`);
    expect(out.at(-1)).toMatch(/^DONE Dry run finished/);
    expect(calls()).not.toMatch(/^install /m);
    expect(calls()).not.toMatch(/^update /m);
    expect(fs.existsSync(path.join(home, 'fallback'))).toBe(false);
  });

  it.skipIf(!hasSh)('removes a stray plugin file Unraid registered under the wrong name', () => {
    fs.mkdirSync(path.join(home, 'plugins'), { recursive: true });
    setDownload(plgText(target));
    setReleases([releaseEntry()]);
    const r = run({ target }, { BOSUN_FAKE_PLG_VERSION: '7.0.1', BOSUN_FAKE_STRAY_PLG: 'bosun-unraid-7.4.2.plg' });
    const stray = path.join(home, 'plugins', 'bosun-unraid-7.4.2.plg');
    expect(lines(r.stdout).join('\n')).toContain(`[step] Removed ${stray}:`);
    expect(fs.existsSync(stray)).toBe(false);
    expect(fs.existsSync(path.join(home, 'plugins', 'unRAIDServer.plg'))).toBe(true);
    expect(fs.readFileSync(path.join(home, 'install-name'), 'utf8').trim()).toBe('unRAIDServer.plg');
    expect(fs.existsSync(path.join(home, 'fallback'))).toBe(false);
  });

  it.skipIf(!hasSh)('reports an update that did not finish cleanly', () => {
    expectCleanFailure(run({ target }, { BOSUN_FAKE_NO_MARKER: '1' }), /reboot marker is missing/);
    resetState();
    fs.rmSync(path.join(home, 'changes'), { force: true });
    expectCleanFailure(run({ target }, { BOSUN_FAKE_NO_CHANGES: '1' }), /names no version, not 7\.4\.2/);
    resetState();
    expectCleanFailure(run({ target }, { BOSUN_FAKE_CHANGES_VERSION: '7.4.0' }), /names 7\.4\.0, not 7\.4\.2/);
    resetState();
    expectCleanFailure(run({ target }, { BOSUN_FAKE_NO_PREVIOUS: '1' }), /previous\/bzroot is missing/);
    resetState();
    expectCleanFailure(run({ target }, { BOSUN_FAKE_NO_SHA: '1' }), /no .*bz\*\.sha256 files were found/);
    resetState();
    expectCleanFailure(run({ target }, { BOSUN_FAKE_BAD_SHA: '1' }), /bzroot\.sha256 does not match/);
    resetState();
    expectCleanFailure(run({ target }, { BOSUN_FAKE_NO_DATA: '1' }), /bzroot\.sha256 has no data file/);
  });

  it.skipIf(!hasSh)('reports a failing plugin update and changes nothing in /boot itself', () => {
    const before = fs.readdirSync(boot).sort();
    const failed = run({ target }, { BOSUN_FAKE_NO_WRITES: '1', BOSUN_FAKE_UPDATE_EXIT: '1' });
    expect(lines(failed.stdout).at(-1)).toMatch(/^ERROR: Unraid's plugin update failed \(exit 1\)/);
    expect(fs.readdirSync(boot).sort()).toEqual(before);

    const noSuccess = run({ target }, { BOSUN_FAKE_NO_WRITES: '1', BOSUN_FAKE_NO_SUCCESS: '1' });
    expect(lines(noSuccess.stdout).at(-1)).toMatch(/^ERROR: Unraid's plugin update did not report success/);
    expect(fs.readdirSync(boot).sort()).toEqual(before);
  });

  it.skipIf(!hasSh)('never reboots, stops the array or touches Docker', () => {
    const r = run({ target });
    expect(lines(r.stdout).at(-1)).toMatch(/^DONE Unraid/);
    expect(forbidden()).toBe('');
  });

  it.skipIf(!hasSh)('asks the release endpoint with the same URL as the check', () => {
    const inv = buildScriptInvocation('unraid', read('check-unraid.sh'), {});
    const shell = spawnSync('sh', ['-c', 'command -v sh'], { encoding: 'utf8' }).stdout.trim() || 'sh';
    const env = { ...process.env, ...defaults() };
    spawnSync(shell, ['-c', `PATH='${bin.replace(/\\/g, '/')}':"$PATH" ${inv.command}`], { input: inv.stdin, encoding: 'utf8', env });
    const checkUrl = fs.readFileSync(path.join(home, 'url'), 'utf8');
    fs.rmSync(path.join(home, 'url'), { force: true });
    run({ target }, { BOSUN_UNRAID_DRY_RUN: '1' });
    const installUrl = fs.readFileSync(path.join(home, 'url'), 'utf8');
    expect(installUrl).toBe(checkUrl);
    expect(Array.from(new URL(installUrl).searchParams.keys()).sort()).toEqual(['branch', 'current_version']);
  });
});

describe('OS Update Check, Unraid spec and view', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets', 'updates', 'manifest.json'), 'utf8'));
  const parsed = validateManifest(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  const widget = parsed.value.widgets[0];
  const spec = widget.spec as any;
  const blocks = spec.view.blocks as any[];
  const stat = blocks.find((b) => b.type === 'stat')!;
  const updatesTile = stat.items[0];
  const securityTile = stat.items[1];
  const upToDate = blocks.find((b) => b.type === 'notice' && b.text === 'System up to date')!;
  const unsupported = blocks.find((b) => b.type === 'notice' && String(b.text).includes('cannot be checked'))!;
  const install = spec.actions.find((a: any) => a.id === 'install');
  const installUnraid = spec.actions.find((a: any) => a.id === 'install_unraid');
  const restartNotice = blocks.find((b) => b.type === 'notice' && b.text === 'Restart required.')!;
  const unraidNotice = blocks.find((b) => b.type === 'notice' && String(b.text).includes('Restart required to finish Unraid'))!;

  afterAll(() => { clearAdapterCache(); clearOsPackagesCache(); });

  it('parses and resolves the Unraid files from the platform chain', () => {
    getAdapter('unraid');
    expect(supportsCovers(widget.supports, 'unraid', 'posix')).toBe(true);
    expect(scriptFileFor(spec.scripts.check, 'unraid')).toBe('scripts/check-unraid.sh');
    expect(scriptFileFor(spec.scripts.check, 'linux')).toBe('scripts/check.sh');
    expect(scriptFileFor(spec.scripts.install, 'unraid')).toBe('scripts/install-unraid.sh');
    expect(scriptFileFor(spec.scripts.install, 'linux')).toBe('scripts/install.sh');
  });

  it('shows — and "not supported" in both tiles when data.supported is false', () => {
    const ctx = (supported: boolean) => ({ data: { supported, updatesAvailable: 0, securityUpdates: 0 }, config: { look: 'tiles' } });
    for (const tile of [updatesTile, securityTile]) {
      expect(evalCond(tile.when, ctx(false))).toBe(false);
      expect(tile.alternatives[0]).toMatchObject({ value: '—', sub: 'not supported' });
      expect(evalCond(tile.alternatives[0].when, ctx(false))).toBe(true);
      expect(evalCond(tile.when, ctx(true))).toBe(true);
    }
  });

  it('shows the unsupported warning and never "System up to date"', () => {
    expect(evalCond(unsupported.when, { data: { supported: false, note: 'No supported package manager was found' }, config: { look: 'details' } })).toBe(true);
    expect(evalCond(unsupported.when, { data: { supported: false, note: 'No supported package manager was found' }, config: { look: 'tiles' } })).toBe(false);
    expect(evalCond(upToDate.when, { data: { supported: false, updatesAvailable: 0 }, config: { look: 'details' } })).toBe(false);
    expect(evalCond(upToDate.when, { data: { supported: true, updatesAvailable: 0 }, config: { look: 'details' } })).toBe(true);
    expect(evalCond(upToDate.when, { data: { updatesAvailable: 0 }, config: { look: 'details' } })).toBe(true);
  });

  it('hides the Install action on Unraid and on unsupported hosts', () => {
    const ctx = (data: Record<string, unknown>) => ({ data });
    expect(evalCond(install.when, ctx({ updatesAvailable: 1, supported: true, manager: 'unraid' }))).toBe(false);
    expect(evalCond(install.when, ctx({ updatesAvailable: 1, supported: false, manager: 'none' }))).toBe(false);
    expect(evalCond(install.when, ctx({ updatesAvailable: 1, supported: true, manager: 'apt' }))).toBe(true);
    expect(evalCond(install.when, ctx({ updatesAvailable: 0, supported: true, manager: 'apt' }))).toBe(false);
  });

  it('offers the Unraid install action only on Unraid with an eligible update and no pending restart', () => {
    const ctx = (data: Record<string, unknown>) => ({ data });
    const base = { manager: 'unraid', updatesAvailable: 1, eligible: true, rebootRequired: false, supported: true };
    expect(evalCond(installUnraid.when, ctx(base))).toBe(true);
    expect(evalCond(installUnraid.when, ctx({ ...base, manager: 'apt' }))).toBe(false);
    expect(evalCond(installUnraid.when, ctx({ ...base, updatesAvailable: 0 }))).toBe(false);
    expect(evalCond(installUnraid.when, ctx({ ...base, eligible: false }))).toBe(false);
    expect(evalCond(installUnraid.when, ctx({ ...base, rebootRequired: true }))).toBe(false);
    expect(evalCond(installUnraid.when, ctx({ ...base, supported: false }))).toBe(false);
  });

  it('marks the Unraid install action destructive, needs a typed confirmation and passes the confirmed version', () => {
    expect(installUnraid.confirm).toMatchObject({ destructive: true });
    expect(installUnraid.confirm.requireText).toBeTruthy();
    expect(installUnraid.variants[0]).toMatchObject({ script: 'install', args: { target: 'data.latestVersion' } });
    expect(installUnraid.job).toBe(true);
    expect(installUnraid.after).toBe('refresh');
    expect(spec.scripts.install.params.target).toBeTruthy();
  });

  it('says which Unraid release the restart will finish', () => {
    expect(unraidNotice).toBeTruthy();
    expect(evalCond(unraidNotice.when, { data: { rebootRequired: true, manager: 'unraid' } })).toBe(true);
    expect(evalCond(unraidNotice.when, { data: { rebootRequired: true, manager: 'apt' } })).toBe(false);
    expect(evalCond(restartNotice.when, { data: { rebootRequired: true, manager: 'unraid' } })).toBe(false);
    expect(evalCond(restartNotice.when, { data: { rebootRequired: true, manager: 'apt' } })).toBe(true);
  });

  it('documents the Unraid install path', () => {
    const readme = fs.readFileSync(path.join(process.cwd(), 'README.md'), 'utf8');
    expect(readme).toMatch(/On Unraid it can also install/);
    expect(readme).toMatch(/plugin tool/);
  });
});

describe('OS Update Check, Windows scripts', () => {
  const check = read('check.ps1');
  const install = read('install.ps1');

  it('the check reads the reboot-pending state from the registry, never from the COM class a remote session is refused', () => {
    expect(check).not.toMatch(/New-Object -ComObject Microsoft.Update.SystemInfo/);
    expect(check).toContain('WindowsUpdate\\Auto Update\\RebootRequired');
    expect(check).toContain('Component Based Servicing\\RebootPending');
  });

  it('the check reports a failed search as an error, never as "up to date"', () => {
    expect(check).toMatch(/catch \{[\s\S]*\$result\.error/);
  });

  it('the install runs as a SYSTEM scheduled task (remote sessions are refused by the Update Agent) and never restarts the host', () => {
    expect(install).toContain("-UserId 'SYSTEM'");
    expect(install).toContain('Register-ScheduledTask');
    expect(install).not.toMatch(/Restart-Computer|shutdown(\.exe)?\s+\/r/i);
  });

  it('both are plain ASCII (PowerShell 5.1 reads a BOM-less file as ANSI)', () => {
    // eslint-disable-next-line no-control-regex
    for (const text of [check, install]) expect(/[^\x00-\x7f]/.test(text)).toBe(false);
  });
});

describe('OS Update Check, the spec keeps the background check read-only', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets', 'updates', 'manifest.json'), 'utf8'));
  const parsed = validateManifest(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  const widget = parsed.value.widgets[0];
  const spec = widget.spec as any;
  const blocks = spec.view.blocks as any[];

  it('the collection runs the script without the refresh, and only "Check for updates" asks for it', () => {
    expect(spec.data).toMatchObject({ source: 'command', script: 'check', cacheSec: 21600 });
    expect(spec.scripts.check.params.refresh).toBeUndefined();
    expect(spec.scripts.check_refresh.params.refresh).toMatchObject({ type: 'boolean', default: true });
    const checkNow = spec.actions.find((a: any) => a.id === 'check_now');
    expect(checkNow).toMatchObject({ stores: 'data', variants: [{ script: 'check_refresh', args: { refresh: 'literal:true' } }] });
    // the background check and the button run the same file: only the parameter tells them apart
    for (const platform of ['linux', 'unraid', 'freebsd', 'windows']) {
      expect(scriptFileFor(spec.scripts.check_refresh, platform)).toBe(scriptFileFor(spec.scripts.check, platform));
    }
  });

  it('shows a stale package list, and a refresh that failed, only when the check reports them', () => {
    const age = blocks.find(b => b.type === 'notice' && b.text === '{data.listAgeNote}')!;
    expect(age).toBeDefined();
    expect(evalCond(age.when, { data: { listAgeNote: 'The package list is 10 days old. Check for updates to refresh it.' }, config: { look: 'details' } })).toBe(true);
    expect(evalCond(age.when, { data: { listAgeHours: 3 }, config: { look: 'details' } })).toBe(false);
    expect(evalCond(age.when, { data: {}, config: { look: 'tiles' } })).toBe(false);
    const failed = blocks.find(b => b.type === 'notice' && b.text === '{data.refreshError}')!;
    expect(failed).toBeDefined();
    expect(evalCond(failed.when, { data: { refreshError: 'The package list could not be refreshed: E: ...' }, config: { look: 'details' } })).toBe(true);
    expect(evalCond(failed.when, { data: { updatesAvailable: 2 }, config: { look: 'details' } })).toBe(false);
  });
});
