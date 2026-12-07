/** OS Update Check on FreeBSD: the pkg(8) check and install scripts, run against stub commands. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { validateManifest } from './package-manifest';
import { scriptFileFor } from './runtime/legacy-keys';

const dir = path.join(__dirname, '../../../widgets/updates');
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

const UPGRADE = `Updating FreeBSD-ports repository catalogue...
Checking for upgrades (3 candidates): .. done
Processing candidates (3 candidates): .. done
The following 3 package(s) will be affected (of 0 checked):

New packages to be INSTALLED:
\tlibfoo: 2.0 [FreeBSD-ports]

Installed packages to be UPGRADED:
\tcurl: 8.5.0 -> 8.6.0 [FreeBSD-ports]
\topenssl: 3.0.1 -> 3.0.2 [FreeBSD-ports]

Installed packages to be REMOVED:
\told: 1.0

Number of packages to be installed: 1

1 MiB to be downloaded.
`;

let bin: string;
const stub = (name: string, body: string) => { fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); };
const run = (script: string, env: Record<string, string> = {}) => execFileSync('sh', [path.join(dir, 'scripts', script)], {
  env: { PATH: `${bin}:/usr/bin:/bin`, ...env } as unknown as NodeJS.ProcessEnv, encoding: 'utf8',
});

beforeEach(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-fb-'));
  fs.writeFileSync(path.join(bin, 'upgrade.txt'), UPGRADE);
  stub('pkg', `case "$1" in
  upgrade) if [ "$2" = "-n" ]; then cat "${bin}/upgrade.txt"; else echo "[1/3] Installing libfoo-2.0:"; echo "[2/3] Upgrading curl from 8.5.0 to 8.6.0..."; echo "[3/3] Upgrading openssl from 3.0.1 to 3.0.2..."; if [ -f "${bin}/fail" ]; then exit 1; fi; fi ;;
  update) echo "$@ (as $(id -un))" >> "${bin}/log" ;;
  audit) [ -f "${bin}/vuln" ] && cat "${bin}/vuln" ;;
esac`);
  stub('uname', 'echo 15.1-RELEASE-p8');
  stub('freebsd-version', 'cat "' + bin + '/kernel" 2>/dev/null || echo 15.1-RELEASE-p8');
  stub('id', '[ "$1" = "-u" ] && echo 1001 || echo bosun-svc');
  stub('sudo', 'exit 1');
  stub('doas', '[ "$1" = "-n" ] && shift; if [ "$1" = true ]; then exit 0; fi; exec "$@"');
});
afterEach(() => { fs.rmSync(bin, { recursive: true, force: true }); });

describe('OS Update Check package on FreeBSD', () => {
  it('is valid, supports freebsd and picks the FreeBSD scripts', () => {
    const r = validateManifest(manifest);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(manifest.widgets[0].supports).toEqual(['linux', 'freebsd', 'windows']);
    const scripts = (r.value.widgets[0].spec as unknown as { scripts: Record<string, any> }).scripts;
    expect(scriptFileFor(scripts.check, 'freebsd')).toBe('scripts/check-freebsd.sh');
    expect(scriptFileFor(scripts.install, 'freebsd')).toBe('scripts/install-freebsd.sh');
    expect(scriptFileFor(scripts.check, 'linux')).toBe('scripts/check.sh');
  });
});

describe('check-freebsd.sh', () => {
  it('lists upgrades and new dependencies, not removals', () => {
    const out = JSON.parse(run('check-freebsd.sh'));
    expect(out).toMatchObject({ manager: 'pkg', updatesAvailable: 3, securityUpdates: 0, rebootRequired: false });
    expect(out.packages).toEqual([
      { name: 'libfoo', current_version: '', new_version: '2.0', is_security: false },
      { name: 'curl', current_version: '8.5.0', new_version: '8.6.0', is_security: false },
      { name: 'openssl', current_version: '3.0.1', new_version: '3.0.2', is_security: false },
    ]);
  });

  it('marks an installed package that pkg audit reports as a security update', () => {
    fs.writeFileSync(path.join(bin, 'vuln'), 'openssl-3.0.1\n');
    const out = JSON.parse(run('check-freebsd.sh'));
    expect(out.securityUpdates).toBe(1);
    expect(out.packages.find((p: { name: string }) => p.name === 'openssl').is_security).toBe(true);
    expect(out.packages.find((p: { name: string }) => p.name === 'curl').is_security).toBe(false);
  });

  it('reports a pending kernel as a restart, and nothing pending as an empty list', () => {
    fs.writeFileSync(path.join(bin, 'kernel'), '15.1-RELEASE-p9\n');
    fs.writeFileSync(path.join(bin, 'upgrade.txt'), 'Checking for upgrades (0 candidates): done\nYour packages are up to date.\n');
    expect(JSON.parse(run('check-freebsd.sh'))).toEqual({ manager: 'pkg', updatesAvailable: 0, securityUpdates: 0, rebootRequired: true, packages: [] });
  });

  it('refreshes the catalogue through doas when it works, and still checks without any elevation', () => {
    run('check-freebsd.sh');
    expect(fs.readFileSync(path.join(bin, 'log'), 'utf8')).toContain('update -q');
    stub('doas', 'exit 1');
    fs.rmSync(path.join(bin, 'log'));
    expect(JSON.parse(run('check-freebsd.sh')).updatesAvailable).toBe(3);
    expect(fs.existsSync(path.join(bin, 'log'))).toBe(false);
  });
});

describe('install-freebsd.sh', () => {
  it('streams progress through doas and ends with DONE', () => {
    const out = run('install-freebsd.sh').trim().split('\n');
    expect(out).toContain('[step] Installing updates with pkg');
    expect(out.filter(l => l.startsWith('PROGRESS'))).toEqual(['PROGRESS 1/3', 'PROGRESS 2/3', 'PROGRESS 3/3']);
    expect(out[out.length - 1]).toBe('DONE Updates installed');
  });

  it('says a restart is needed when the installed kernel differs from the running one', () => {
    fs.writeFileSync(path.join(bin, 'kernel'), '15.1-RELEASE-p9\n');
    expect(run('install-freebsd.sh').trim().split('\n').pop()).toBe('DONE Updates installed. The server needs a restart.');
  });

  it('reports a failed upgrade, and a missing passwordless sudo or doas', () => {
    fs.writeFileSync(path.join(bin, 'fail'), '');
    expect(run('install-freebsd.sh').trim().split('\n').pop()).toBe('ERROR: Update failed (exit 1)');
    stub('doas', 'exit 1');
    expect(run('install-freebsd.sh').trim()).toBe('ERROR: Passwordless sudo or doas is required for the SSH user');
  });
});
