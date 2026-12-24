import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { clearAdapterCache, getAdapter } from './registry';
import { clearOsPackagesCache } from './loader';
import { getWebAdapter } from './web';
import { isWolInstalled, selectWolInstallPlan, type WolInstallPlan } from '@/lib/network/host-wol';
import type { OsWol } from './adapter';
import type { CommandResult } from '@/lib/ssh/connection-pool';

/** The pre-phase-3 install-plan functions, copied here as the oracle for the move. */
function oldInstallPlan(platform: 'linux' | 'windows', osType: string | null): WolInstallPlan {
  if (platform === 'windows') {
    return {
      supported: false,
      command: null,
      note: 'Install a wakeonlan CLI on the Windows host and ensure it is on PATH, then retry.',
    };
  }
  const t = (osType || '').toLowerCase();
  if (t.includes('unraid') || t.includes('slackware')) {
    return { supported: true, command: '/sbin/slackpkg -batch=on -default_answer=y install wakeonlan' };
  }
  if (t.includes('rhel') || t.includes('centos') || t.includes('fedora') || t.includes('rocky') || t.includes('alma')) {
    return { supported: true, command: 'dnf install -y wakeonlan' };
  }
  return { supported: true, command: 'apt-get install -y wakeonlan' };
}

const LINUX_CHECK = 'command -v wakeonlan >/dev/null 2>&1 && echo INSTALLED || echo MISSING';
const WINDOWS_CHECK = "if (Get-Command wakeonlan -ErrorAction SilentlyContinue) { 'INSTALLED' } else { 'MISSING' }";

const OS_TYPES: Array<string | null> = [
  'ubuntu', 'debian', 'fedora', 'rhel', 'centos', 'rocky', 'alma', 'alpine', 'arch',
  'unraid', 'slackware', 'generic', '', null, 'Ubuntu', 'Red Hat Enterprise Linux', 'Windows',
];

function planOf(platform: 'linux' | 'windows', osType: string | null): WolInstallPlan {
  return selectWolInstallPlan(getAdapter(platform).manifest.wol, osType);
}

/** The report appended to a Windows command (see PlatformAdapter.reportExitCode). */
const EXIT_REPORT = '\n\nif (-not $?) { if (Get-Variable LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue) { exit $LASTEXITCODE }; exit 1 }';

const MAC = 'AA:BB:CC:DD:EE:FF';
const WAKE_LINE = `wakeonlan -i 192.168.1.255 ${MAC}`;

function recorder(replies: Record<string, Partial<CommandResult>> = {}) {
  const calls: string[] = [];
  const run = async (command: string) => {
    calls.push(command);
    return { stdout: '', stderr: '', exitCode: 0, durationMs: 1, ...(replies[command] || {}) };
  };
  return { run, calls };
}

describe('Wake-on-LAN data matches the pre-change plans', () => {
  it.each(OS_TYPES)('linux os_type %s', osType => {
    expect(planOf('linux', osType)).toEqual(oldInstallPlan('linux', osType));
  });

  it.each(OS_TYPES)('windows os_type %s', osType => {
    expect(planOf('windows', osType)).toEqual(oldInstallPlan('windows', osType));
  });

  it('keeps the check commands exactly', () => {
    expect(getAdapter('linux').manifest.wol.check).toBe(LINUX_CHECK);
    expect(getAdapter('windows').manifest.wol.check).toBe(WINDOWS_CHECK);
  });

  it('selects the first matching plan and falls back to the default', () => {
    const wol = getAdapter('linux').manifest.wol;
    expect(selectWolInstallPlan(wol, 'unraid').command).toBe('/sbin/slackpkg -batch=on -default_answer=y install wakeonlan');
    expect(selectWolInstallPlan(wol, 'almalinux').command).toBe('dnf install -y wakeonlan');
    expect(selectWolInstallPlan(wol, 'gentoo').command).toBe('apt-get install -y wakeonlan');
  });
});

describe('isWolInstalled', () => {
  it('runs the package check command and reads INSTALLED', async () => {
    const calls: string[] = [];
    const run = async (command: string) => {
      calls.push(command);
      return { stdout: command === 'check' ? 'INSTALLED' : 'MISSING', stderr: '', exitCode: 0, durationMs: 1 };
    };
    const wol: OsWol = { check: 'check', installPlans: [{ match: { default: true }, command: null, canInstall: false }] };
    expect(await isWolInstalled(run, wol.check)).toBe(true);
    expect(calls).toEqual(['check']);
  });

  it('reports missing when the command does not print INSTALLED', async () => {
    const run = async () => ({ stdout: 'MISSING', stderr: '', exitCode: 0, durationMs: 1 });
    expect(await isWolInstalled(run, 'check')).toBe(false);
  });
});

describe('the package install path', () => {
  function runner(replies: Record<string, Partial<CommandResult>>) {
    const calls: string[] = [];
    const run = async (command: string) => {
      calls.push(command);
      return { stdout: '', stderr: '', exitCode: 0, durationMs: 1, ...(replies[command] || {}) };
    };
    return { run, calls };
  }

  it('uses sudo when the login is not root, then rechecks with the package command', async () => {
    const check = getAdapter('linux').manifest.wol.check;
    const { run, calls } = runner({
      'id -u': { stdout: '1000\n' },
      'sudo -n apt-get install -y wakeonlan': { stdout: 'installed' },
      [check]: { stdout: 'INSTALLED' },
    });
    const result = await getWebAdapter('linux').wol.install({ run, runPS: run }, 'ubuntu');
    expect(calls).toEqual(['id -u', 'sudo -n apt-get install -y wakeonlan', check]);
    expect(result).toEqual({ supported: true, command: 'apt-get install -y wakeonlan', installed: true });
  });

  it('runs the command directly as root', async () => {
    const check = getAdapter('linux').manifest.wol.check;
    const { run, calls } = runner({
      'id -u': { stdout: '0\n' },
      'dnf install -y wakeonlan': { stdout: '' },
      [check]: { stdout: 'MISSING' },
    });
    const result = await getWebAdapter('linux').wol.install({ run, runPS: run }, 'fedora');
    expect(calls).toEqual(['id -u', 'dnf install -y wakeonlan', check]);
    expect(result).toEqual({ supported: true, command: 'dnf install -y wakeonlan', installed: false });
  });

  it('returns the note for a host that cannot install automatically', async () => {
    const { run, calls } = runner({});
    const result = await getWebAdapter('windows').wol.install({ run, runPS: run }, 'windows');
    expect(calls).toEqual([]);
    expect(result.supported).toBe(false);
    expect(result.note).toContain('Install a wakeonlan CLI');
  });
});

describe('Wake-on-LAN sent through a host', () => {
  it('reports the wake command on Windows and leaves the check command as it is', async () => {
    const { run, calls } = recorder({ [`${WAKE_LINE}${EXIT_REPORT}`]: { exitCode: 1, stderr: 'not recognized' }, [WINDOWS_CHECK]: { stdout: 'MISSING' } });
    const outcome = await getWebAdapter('windows').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 9);
    expect(outcome).toMatchObject({ ok: false, needsInstall: true });
    expect(calls).toEqual([`${WAKE_LINE}${EXIT_REPORT}`, WINDOWS_CHECK]);
  });

  it('sends a successful Windows wake with the report and returns ok', async () => {
    const { run, calls } = recorder();
    const outcome = await getWebAdapter('windows').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 9);
    expect(outcome).toMatchObject({ ok: true, needsInstall: false });
    expect(calls).toEqual([`${WAKE_LINE}${EXIT_REPORT}`]);
  });

  it('keeps an installed-but-failed Windows send as a send failure, not an install', async () => {
    const { run, calls } = recorder({ [`${WAKE_LINE}${EXIT_REPORT}`]: { exitCode: 1, stderr: 'send failed' }, [WINDOWS_CHECK]: { stdout: 'INSTALLED' } });
    const outcome = await getWebAdapter('windows').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 9);
    expect(outcome).toMatchObject({ ok: false, needsInstall: false, error: 'send failed' });
    expect(calls).toEqual([`${WAKE_LINE}${EXIT_REPORT}`, WINDOWS_CHECK]);
  });

  it('leaves the Linux wake and check commands byte for byte', async () => {
    const { run, calls } = recorder({ [WAKE_LINE]: { exitCode: 1, stderr: 'not found' }, [LINUX_CHECK]: { stdout: 'MISSING' } });
    const outcome = await getWebAdapter('linux').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 9);
    expect(outcome).toMatchObject({ ok: false, needsInstall: true });
    expect(calls).toEqual([WAKE_LINE, LINUX_CHECK]);
  });

  it('sends a successful Linux wake as one unchanged command', async () => {
    const { run, calls } = recorder();
    const outcome = await getWebAdapter('linux').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 9);
    expect(outcome).toMatchObject({ ok: true, needsInstall: false });
    expect(calls).toEqual([WAKE_LINE]);
  });
});

/** What wakeonlan 4.0.0 prints when it is given the old -i flag (exit 2). */
const V4_REJECTS_I = 'usage: wakeonlan [-h] [-o HOST] [-p PORT] [-n INTERFACE] [-4] [-6]\n'
  + '          mac address [mac address ...]\n'
  + 'wakeonlan: error: unrecognized arguments: -i';

describe('version 4 of the wakeonlan tool', () => {
  it('retries with -o on Windows, both commands carrying the exit-code report', async () => {
    const oldLine = `${WAKE_LINE}${EXIT_REPORT}`;
    const newLine = `wakeonlan -o 192.168.1.255 ${MAC}${EXIT_REPORT}`;
    const { run, calls } = recorder({ [oldLine]: { exitCode: 2, stderr: V4_REJECTS_I } });
    const outcome = await getWebAdapter('windows').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 9);
    expect(outcome).toMatchObject({ ok: true, needsInstall: false });
    expect(calls).toEqual([oldLine, newLine]);
  });

  it('retries with -o on Linux', async () => {
    const newLine = `wakeonlan -o 192.168.1.255 ${MAC}`;
    const { run, calls } = recorder({ [WAKE_LINE]: { exitCode: 2, stderr: V4_REJECTS_I } });
    const outcome = await getWebAdapter('linux').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 9);
    expect(outcome).toMatchObject({ ok: true, needsInstall: false });
    expect(calls).toEqual([WAKE_LINE, newLine]);
  });

  it('keeps a port other than 9 in both runs', async () => {
    const oldLine = `wakeonlan -i 192.168.1.255 -p 7 ${MAC}`;
    const newLine = `wakeonlan -o 192.168.1.255 -p 7 ${MAC}`;
    const { run, calls } = recorder({ [oldLine]: { exitCode: 2, stderr: V4_REJECTS_I } });
    const outcome = await getWebAdapter('linux').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 7);
    expect(outcome).toMatchObject({ ok: true, needsInstall: false, port: 7 });
    expect(calls).toEqual([oldLine, newLine]);
  });

  it('lets a failing second run decide the result', async () => {
    const oldLine = `${WAKE_LINE}${EXIT_REPORT}`;
    const newLine = `wakeonlan -o 192.168.1.255 ${MAC}${EXIT_REPORT}`;
    const { run, calls } = recorder({
      [oldLine]: { exitCode: 2, stderr: V4_REJECTS_I },
      [newLine]: { exitCode: 1, stderr: 'permission denied' },
      [WINDOWS_CHECK]: { stdout: 'INSTALLED' },
    });
    const outcome = await getWebAdapter('windows').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 9);
    expect(outcome).toMatchObject({ ok: false, needsInstall: false, error: 'permission denied' });
    expect(calls).toEqual([oldLine, newLine, WINDOWS_CHECK]);
  });

  it.each([
    ['the tool is missing', { exitCode: 127, stderr: 'wakeonlan: not found' }],
    ['the address is rejected', { exitCode: 1, stderr: 'OSError: address is not valid' }],
    ['another flag is unknown', { exitCode: 2, stderr: 'wakeonlan: error: unrecognized arguments: -x' }],
    ['the long flag is unknown', { exitCode: 2, stderr: 'wakeonlan: error: unrecognized arguments: --ip' }],
  ])('does not retry when %s', async (_label, reply) => {
    const { run, calls } = recorder({ [WAKE_LINE]: reply, [LINUX_CHECK]: { stdout: 'MISSING' } });
    const outcome = await getWebAdapter('linux').wol.wake({ run, runPS: run }, MAC, '192.168.1.255', 9);
    expect(outcome).toMatchObject({ ok: false, needsInstall: true });
    expect(calls).toEqual([WAKE_LINE, LINUX_CHECK]);
  });
});

describe('the Windows package install path', () => {
  const repoOsDir = path.join(process.cwd(), 'os');
  const tempDirs: string[] = [];
  let previousOsDir: string | undefined;

  /** The real Windows package with an installable Wake-on-LAN plan (the shipped one is manual only). */
  function tempOsDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-wol-install-'));
    tempDirs.push(dir);
    fs.cpSync(path.join(repoOsDir, 'linux'), path.join(dir, 'linux'), { recursive: true });
    fs.cpSync(path.join(repoOsDir, 'windows'), path.join(dir, 'windows'), { recursive: true });
    const file = path.join(dir, 'windows', 'os.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.wol = {
      check: WINDOWS_CHECK,
      installPlans: [{ match: { default: true }, label: 'winget', command: 'winget install wakeonlan', canInstall: true }],
    };
    fs.writeFileSync(file, JSON.stringify(manifest));
    return dir;
  }

  beforeEach(() => {
    previousOsDir = process.env.BOSUN_OS_DIR;
    process.env.BOSUN_OS_DIR = tempOsDir();
    clearOsPackagesCache();
    clearAdapterCache();
  });

  afterEach(() => {
    if (previousOsDir === undefined) delete process.env.BOSUN_OS_DIR;
    else process.env.BOSUN_OS_DIR = previousOsDir;
    clearOsPackagesCache();
    clearAdapterCache();
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports the install command and returns the plain one for people and audits', async () => {
    const { run, calls } = recorder({ ['winget install wakeonlan' + EXIT_REPORT]: { stdout: 'installed' }, [WINDOWS_CHECK]: { stdout: 'INSTALLED' } });
    const result = await getWebAdapter('windows').wol.install({ run, runPS: run }, 'windows');
    expect(calls).toEqual(['winget install wakeonlan' + EXIT_REPORT, WINDOWS_CHECK]);
    expect(result).toEqual({ supported: true, command: 'winget install wakeonlan', installed: true });
  });

  it('reports a non-zero install exit as the error', async () => {
    const { run } = recorder({ ['winget install wakeonlan' + EXIT_REPORT]: { exitCode: 1, stderr: 'no such package' } });
    const result = await getWebAdapter('windows').wol.install({ run, runPS: run }, 'windows');
    expect(result).toMatchObject({ supported: true, command: 'winget install wakeonlan', error: 'no such package', installed: false });
  });
});
