import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { buildScriptInvocation, scriptFileFor } from './runtime/script-run';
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
// The dnf case only makes sense when the host has no apt-get: the script checks apt first, so a
// developer machine with apt always answers as apt. The Docker builder (Alpine) has no apt-get.
const hasApt = hasSh && spawnSync('sh', ['-c', 'command -v apt-get >/dev/null 2>&1']).status === 0;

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

/** A directory of symlinks to the shell tools a check script needs, but no package manager. */
function toolDir(): string {
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-tools-'));
  for (const name of ['sh', 'mktemp', 'rm', 'cat', 'awk', 'sed', 'grep', 'head']) {
    const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    if (found) fs.symlinkSync(found, path.join(tools, name));
  }
  return tools;
}

describe('OS Update Check, Linux check script', () => {
  let bin = '';
  beforeAll(() => { bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-fakepm-')); });
  afterAll(() => { fs.rmSync(bin, { recursive: true, force: true }); });
  const fake = (name: string, body: string) => { fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); };
  const clear = () => { for (const f of fs.readdirSync(bin)) fs.rmSync(path.join(bin, f)); };

  it.skipIf(!hasAwk)('reads apt: versions, the security origin, counts and the packages', () => {
    clear();
    fake('apt-get', `cat <<'EOF'
Reading package lists...
Inst openssl [3.0.13-0ubuntu3.4] (3.0.13-0ubuntu3.5 Ubuntu:24.04/noble-security [amd64])
Inst curl [8.5.0-2ubuntu10.4] (8.5.0-2ubuntu10.5 Ubuntu:24.04/noble-updates [amd64])
Inst newpkg (1.0 Ubuntu:24.04/noble [amd64])
Conf openssl (3.0.13-0ubuntu3.5 Ubuntu:24.04/noble-security [amd64])
EOF`);
    const r = runWith(bin, read('check.sh'));
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j).toMatchObject({ manager: 'apt', updatesAvailable: 3, securityUpdates: 1, supported: true });
    expect(j.packages[0]).toEqual({ name: 'openssl', current_version: '3.0.13-0ubuntu3.4', new_version: '3.0.13-0ubuntu3.5', is_security: true });
    expect(j.packages[1]).toEqual({ name: 'curl', current_version: '8.5.0-2ubuntu10.4', new_version: '8.5.0-2ubuntu10.5', is_security: false });
    expect(j.packages[2]).toEqual({ name: 'newpkg', current_version: '', new_version: '1.0', is_security: false });
  });

  it.skipIf(!hasAwk || hasApt)('reads dnf check-update output', () => {
    clear();
    fake('dnf', `printf 'kernel.x86_64  6.8.1-1.fc40  updates\\nopenssl.x86_64  3.2.1-2.fc40  updates-security\\n'`);
    const j = JSON.parse(runWith(bin, read('check.sh')).stdout);
    expect(j).toMatchObject({ manager: 'dnf', updatesAvailable: 2, securityUpdates: 1, rebootRequired: false, supported: true });
    expect(j.packages[0]).toEqual({ name: 'kernel.x86_64', current_version: '', new_version: '6.8.1-1.fc40', is_security: false });
  });

  it.skipIf(!hasAwk)('says so when nothing is pending, and reports no package manager when there is none', () => {
    clear();
    fake('apt-get', 'echo "Reading package lists..."');
    expect(JSON.parse(runWith(bin, read('check.sh')).stdout)).toMatchObject({ manager: 'apt', updatesAvailable: 0, securityUpdates: 0, supported: true, packages: [] });
  });

  it.skipIf(!hasAwk)('says it cannot check when there is no supported package manager, never "up to date"', () => {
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
    clear();
    const lines = Array.from({ length: 250 }, (_, i) => `Inst pkg${i}+x [1:2.${i}~rc1] (1:3.${i} Debian:12/stable-security [amd64])`).join('\\n');
    fake('apt-get', `printf '${lines}\\n'`);
    const j = JSON.parse(runWith(bin, read('check.sh')).stdout);
    expect(j.updatesAvailable).toBe(250);
    expect(j.packages).toHaveLength(200);
    expect(j.packages[3].name).toBe('pkg3+x');
  });
});

describe('OS Update Check, Linux install script', () => {
  const lines = (out: string) => out.split('\n').filter(Boolean);
  let bin = '';
  beforeAll(() => { bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-fakepm-')); });
  afterAll(() => { fs.rmSync(bin, { recursive: true, force: true }); });
  const fake = (name: string, body: string) => { fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); };
  const clear = () => { for (const f of fs.readdirSync(bin)) fs.rmSync(path.join(bin, f)); };

  it.skipIf(!hasSh)('reports progress per package it sets up, and DONE when apt succeeds', () => {
    clear();
    fake('sudo', 'shift; [ "$1" = "-n" ] && shift; exec "$@"');   // fake sudo -n
    fake('env', 'shift; exec "$@"');
    fake('apt-get', `case " $* " in *" -s "*) printf 'Inst a [1] (2 x)\\nInst b [1] (2 x)\\n';; *) printf 'Unpacking a\\nSetting up a (2) ...\\nSetting up b (2) ...\\n';; esac`);
    const out = lines(runWith(bin, read('install.sh')).stdout);
    expect(out[0]).toMatch(/^\[step\] Installing updates with apt/);
    expect(out).toContain('PROGRESS 1/2');
    expect(out).toContain('PROGRESS 2/2');
    expect(out.at(-1)).toMatch(/^DONE Updates installed/);
  });

  it.skipIf(!hasSh)('explains a missing passwordless sudo, and reports a failing install with its exit code', () => {
    clear();
    fake('sudo', 'echo "sudo: a password is required" >&2; exit 1');
    fake('apt-get', `printf 'Inst a [1] (2 x)\\n'`);
    expect(lines(runWith(bin, read('install.sh')).stdout).at(-1)).toBe('ERROR: Passwordless sudo is required for the SSH user');
    clear();
    fake('sudo', 'shift; [ "$1" = "-n" ] && shift; exec "$@"');
    fake('env', 'shift; exec "$@"');
    fake('apt-get', `case " $* " in *" -s "*) printf 'Inst a [1] (2 x)\\n';; *) echo "E: broken"; exit 100;; esac`);
    expect(lines(runWith(bin, read('install.sh')).stdout).at(-1)).toBe('ERROR: Update failed (exit 100)');
  });

  it.skipIf(!hasSh)('says so when there is no supported package manager', () => {
    clear();
    const only = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-nopm-'));
    try {
      const inv = buildScriptInvocation('linux', read('install.sh'), {});
      // a PATH with only the tools the runner needs, and no package manager
      const r = spawnSync('sh', ['-c', inv.command.replace(/^/, `PATH=${only}:/usr/bin:/bin `)], { input: inv.stdin, encoding: 'utf8' });
      const has = ['apt-get', 'dnf', 'yum'].some(b => spawnSync('sh', ['-c', `command -v ${b}`], { env: { ...process.env, PATH: '/usr/bin:/bin' } }).status === 0);
      if (!has) expect(lines(r.stdout).at(-1)).toMatch(/^ERROR: No supported package manager/);
    } finally { fs.rmSync(only, { recursive: true, force: true }); }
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

  it.skipIf(!hasSh)('refuses to install Unraid OS updates and runs no package tool', () => {
    const marker = path.join(home, 'apt-ran');
    fake('apt-get', `printf x > '${marker}'`);
    const out = runWith(bin, read('install-unraid.sh')).stdout.split('\n').filter(Boolean);
    expect(out).toEqual(["ERROR: Installing Unraid OS updates from Bosun is not supported. Use Unraid's Update OS page."]);
    expect(fs.existsSync(marker)).toBe(false);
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
