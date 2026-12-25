import { describe, it, expect } from 'vitest';
import { runOnServer, isWindows, type PlatformServer } from './platform';
import type { SSHConnectionPool, SSHConnectionConfig, CommandResult } from './connection-pool';
import { SCRIPT_END_MARKER, UTF8_OUTPUT } from '@/lib/collect/windows';

const config: SSHConnectionConfig = { host: 'h', port: 22, username: 'u', privateKey: 'k' };
const result: CommandResult = { stdout: '', stderr: '', exitCode: 0, durationMs: 1 };

function pool() {
  const calls: Array<{ serverId: string; command: string; stdin?: string }> = [];
  const stub = {
    async executeCommand(serverId: string, _cfg: SSHConnectionConfig, command: string, opts: { stdin?: string } = {}) {
      calls.push({ serverId, command, stdin: opts.stdin });
      return result;
    },
  } as unknown as SSHConnectionPool;
  return { pool: stub, calls };
}

describe('runOnServer', () => {
  it('runs a Linux command as it is, with no stdin', async () => {
    const { pool: p, calls } = pool();
    await runOnServer(p, { id: 's1', platform: 'linux' }, config, 'uptime');
    expect(calls).toEqual([{ serverId: 's1', command: 'uptime', stdin: undefined }]);
  });

  it('sends a Windows script on stdin, keeping the command line short', async () => {
    const { pool: p, calls } = pool();
    const script = `Write-Output '${'x'.repeat(50 * 1024)}'`;
    await runOnServer(p, { id: 's1', platform: 'windows' }, config, script);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toMatch(/^@powershell\.exe -NoLogo -NoProfile -NonInteractive -Command "/);
    expect(calls[0].command.length).toBeLessThan(1024);
    expect(calls[0].stdin).toBe(`${UTF8_OUTPUT}${script}\n${SCRIPT_END_MARKER}\n`);
  });

  it('knows which servers are Windows', () => {
    const win: PlatformServer = { id: 'a', platform: 'windows' };
    expect(isWindows(win)).toBe(true);
    expect(isWindows({ platform: null })).toBe(false);
    expect(isWindows(null)).toBe(false);
  });
});
