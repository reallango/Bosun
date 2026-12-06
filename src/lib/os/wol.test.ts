import { describe, it, expect } from 'vitest';
import { getAdapter } from './registry';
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
