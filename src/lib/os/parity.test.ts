import { describe, it, expect } from 'vitest';
import * as linux from '@/lib/collect/linux';
import * as windows from '@/lib/collect/windows';
import { SHELL_VERIFY_COMMAND, parseShellVerification } from '@/lib/ssh/shell-account';
import { WINDOWS_SHELL_VERIFY_COMMAND, parseWindowsShellVerification } from '@/lib/ssh/windows-shell-account';
import { quoteSh, quotePs } from '@/lib/widgets/runtime/script-run';
import { getAdapter } from './registry';

/**
 * Parity for the phase-0 adapters: every value they hand to a host must equal what the legacy code produced.
 * The expected TIERS and banner strings below are copied from poller.js and ws-server.js before the refactor.
 */

const OLD_TIERS = {
  linux: [
    { name: 'fast', probes: ['stat', 'mem', 'load', 'temp', 'netdev', 'diskstats', 'gpu'], periodMs: 0 },
    { name: 'medium', probes: ['df', 'ip'], periodMs: 60000 },
    { name: 'slow', probes: ['services', 'system'], periodMs: 300000 },
  ],
  windows: [
    { name: 'fast', probes: ['stat', 'mem', 'temp', 'netdev', 'diskstats', 'gpu'], periodMs: 0 },
    { name: 'medium', probes: ['df'], periodMs: 120000 },
    { name: 'slow', probes: ['ip', 'services', 'system'], periodMs: 900000 },
  ],
};

const OLD_TERMINAL = {
  linux: {
    mode: 'login-shell',
    banner: '\r\n\u001b[32mConnected to server via SSH\u001b[0m\r\n\r\n',
    clearLoginBanner: true,
  },
  windows: {
    mode: 'exec',
    command: 'powershell -NoLogo -NoProfile',
    banner: '\r\n\u001b[32mConnected to server via PowerShell\u001b[0m\r\n\r\n',
    clearLoginBanner: false,
  },
};

const OLD_POWER = {
  linux: {
    shutdown: "if ! sudo -n true 2>/dev/null; then echo BOSUN_NOSUDO; exit 1; fi; nohup sudo -n sh -c 'sleep 2; systemctl poweroff || shutdown -h now || poweroff' >/dev/null 2>&1 & echo BOSUN_SCHEDULED",
    restart: "if ! sudo -n true 2>/dev/null; then echo BOSUN_NOSUDO; exit 1; fi; nohup sudo -n sh -c 'sleep 2; systemctl reboot || shutdown -r now || reboot' >/dev/null 2>&1 & echo BOSUN_SCHEDULED",
  },
  windows: {
    shutdown: 'shutdown.exe /s /t 3 /c "Bosun: shutdown requested"',
    restart: 'shutdown.exe /r /t 3 /c "Bosun: restart requested"',
  },
};

describe.each(['linux', 'windows'] as const)('%s adapter parity', platform => {
  const adapter = getAdapter(platform);

  it('keeps the legacy tier list exactly', () => {
    expect(adapter.collector.tiers).toEqual(OLD_TIERS[platform]);
  });

  it('builds the same collector command for every tier and probe', () => {
    for (const tier of OLD_TIERS[platform]) {
      const expected = platform === 'windows'
        ? windows.buildCommand(tier.probes)
        : { command: linux.buildCommand(tier.probes), stdin: linux.SCRIPT };
      expect(adapter.collector.buildInvocation(tier.probes)).toEqual(expected);
    }
  });

  it('uses the legacy section splitter and snapshot builder', () => {
    const legacy = platform === 'windows' ? windows : linux;
    const stdout = '@@BOSUN stat\none\n@@BOSUN mem\ntwo\n@@BOSUN end\n';
    expect(adapter.collector.splitSections(stdout)).toEqual(legacy.splitSections(stdout));
    expect(adapter.collector.buildSnapshot({}, {}, 123)).toEqual(legacy.buildSnapshot({}, {}, 123));
  });

  it('keeps the legacy power commands', () => {
    expect(adapter.powerCommand('shutdown')).toBe(OLD_POWER[platform].shutdown);
    expect(adapter.powerCommand('restart')).toBe(OLD_POWER[platform].restart);
  });

  it('keeps the legacy exec invocation', () => {
    if (platform === 'windows') {
      expect(adapter.execInvocation('Get-Date')).toEqual(windows.execScript('Get-Date'));
      expect(adapter.execInvocation('Get-Date', { stdin: 'ignored' })).toEqual(windows.execScript('Get-Date'));
    } else {
      expect(adapter.execInvocation('echo hi')).toEqual({ command: 'echo hi', stdin: undefined });
      expect(adapter.execInvocation('echo hi', { stdin: 'input' })).toEqual({ command: 'echo hi', stdin: 'input' });
    }
  });

  it('keeps the legacy output cleaning', () => {
    if (platform === 'windows') {
      const clixml = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">an error</S></Objs>';
      expect(adapter.cleanOutput(clixml)).toBe(windows.cleanPowerShellOutput(clixml));
    } else {
      for (const value of ['plain', '', undefined, null]) {
        expect(adapter.cleanOutput(value as unknown as string)).toBe(String(value || ''));
      }
    }
  });

  it('keeps the legacy quoting', () => {
    const value = "it's a \"test\" $HOME";
    expect(adapter.quote(value)).toBe(platform === 'windows' ? quotePs(value) : quoteSh(value));
  });

  it('keeps the legacy shell-verification command and parser', () => {
    const expected = platform === 'windows'
      ? windows.execScript(WINDOWS_SHELL_VERIFY_COMMAND)
      : { command: SHELL_VERIFY_COMMAND, stdin: undefined };
    expect(adapter.shellVerify.invocation()).toEqual(expected);
    expect(adapter.shellVerify.timeoutMs).toBe(platform === 'windows' ? 30000 : 15000);

    const stdout = platform === 'windows'
      ? 'WHOAMI HOST\\bosun-user\nADMIN False\nGROUPS HOST\\Users\nHIGH False\nWRITE_WINDIR NO\nREAD_ADMIN_KEYS NO\n'
      : 'WHOAMI bosun-user\nUID 1001\nGROUPS bosun-user\nSUDO_NO\nDOCKER_SOCKET_NO\n';
    const legacy = platform === 'windows' ? parseWindowsShellVerification : parseShellVerification;
    expect(adapter.shellVerify.parse(stdout, 'bosun-user')).toEqual(legacy(stdout, 'bosun-user'));
  });

  it('keeps the legacy terminal block', () => {
    expect(adapter.terminal.mode).toBe(OLD_TERMINAL[platform].mode);
    expect(adapter.terminal.banner).toBe(OLD_TERMINAL[platform].banner);
    expect(adapter.terminal.clearLoginBanner).toBe(OLD_TERMINAL[platform].clearLoginBanner);
    expect(adapter.terminal.command).toBe((OLD_TERMINAL[platform] as { command?: string }).command ?? null);
  });
});
