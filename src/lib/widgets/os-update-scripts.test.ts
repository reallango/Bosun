import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'crypto';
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
