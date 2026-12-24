/**
 * POST /api/servers/{id}/exec and POST /api/servers/{id}/shell/exec: both send the host command through
 * `hostExecCommand`. On a Windows host the adapter appends the exit-code report (a failing program's code survives
 * PowerShell); on a POSIX host the command is sent byte for byte. The audit entry keeps the caller's own command.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  platform: 'windows',
  principal: { userId: 'u1', username: 'admin', role: 'admin', authType: 'api_key', apiKeyId: 'k1' } as Record<string, unknown>,
  serviceRuns: [] as Array<{ command: string; timeoutMs?: number }>,
  shellRuns: [] as Array<{ command: string; timeoutMs?: number }>,
  audits: [] as Array<Record<string, unknown>>,
  result: { stdout: 'out', stderr: '', exitCode: 0, timedOut: false, durationMs: 1 },
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => h.principal,
  requireUserSession: async () => h.principal,
  clientIp: () => '203.0.113.9',
}));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/ssh/connection-pool', () => ({
  loadServerTarget: async () => ({ id: 'srv1', name: 'lab1', platform: h.platform, config: { host: 'h', port: 22, username: 'root', privateKey: 'k' } }),
  runOnServerId: async (_id: string, command: string, opts: { timeoutMs?: number }) => {
    h.serviceRuns.push({ command, timeoutMs: opts.timeoutMs });
    return h.result;
  },
}));
vi.mock('@/lib/ssh/shell-target', () => ({
  loadShellTarget: async () => ({ id: 'srv1', name: 'lab1', platform: h.platform, config: { host: 'h', port: 22, username: 'deploy', privateKey: 'k' } }),
  assertShellAccountSafe: async () => undefined,
  runOnShellTarget: async (_target: unknown, command: string, opts: { timeoutMs?: number }) => {
    h.shellRuns.push({ command, timeoutMs: opts.timeoutMs });
    return h.result;
  },
}));
vi.mock('@/lib/audit/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit/logger')>();
  return { ...actual, logAudit: async (entry: Record<string, unknown>) => { h.audits.push(entry); } };
});
vi.mock('@/lib/utils/rate-limiter', () => ({ consumeActionRateLimit: () => ({ allowed: true }) }));

import { POST as execPOST } from './route';
import { POST as shellExecPOST } from '../shell/exec/route';

/** The report both routes append on Windows (see PlatformAdapter.reportExitCode). */
const EXIT_REPORT = '\n\nif (-not $?) { if (Get-Variable LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue) { exit $LASTEXITCODE }; exit 1 }';

const exec = (command: string) => execPOST(
  new NextRequest('https://bosun.test/api/servers/srv1/exec', { method: 'POST', body: JSON.stringify({ command }) }),
  { params: Promise.resolve({ serverId: 'srv1' }) },
);
const shellExec = (command: string) => shellExecPOST(
  new NextRequest('https://bosun.test/api/servers/srv1/shell/exec', { method: 'POST', body: JSON.stringify({ command }) }),
  { params: Promise.resolve({ serverId: 'srv1' }) },
);

beforeEach(() => {
  h.platform = 'windows';
  h.serviceRuns.length = 0;
  h.shellRuns.length = 0;
  h.audits.length = 0;
  h.result = { stdout: 'out', stderr: '', exitCode: 0, timedOut: false, durationMs: 1 };
});

describe('the REST exec routes on a Windows host', () => {
  it('sends the service-account command with the exit-code report, and audits the original', async () => {
    const res = await exec('  cmd /c exit 7  ');

    expect(res.status).toBe(200);
    expect(h.serviceRuns).toHaveLength(1);
    expect(h.serviceRuns[0].command).toBe('cmd /c exit 7' + EXIT_REPORT);
    expect(h.serviceRuns[0].timeoutMs).toBe(60_000);
    expect(h.audits[0]).toMatchObject({ action: 'server.exec', status: 'success', serverId: 'srv1' });
    expect(h.audits[0].details).toBe('cmd /c exit 7');
    expect(JSON.stringify(h.audits[0])).not.toContain('LASTEXITCODE');
    expect((await res.json()).data).toEqual({ output: 'out', error: '', exitCode: 0, timedOut: false });
  });

  it('sends the shell-account command with the exit-code report, and audits the original', async () => {
    const res = await shellExec('cmd /c exit 7');

    expect(res.status).toBe(200);
    expect(h.shellRuns).toHaveLength(1);
    expect(h.shellRuns[0].command).toBe('cmd /c exit 7' + EXIT_REPORT);
    expect(h.shellRuns[0].timeoutMs).toBe(60_000);
    expect(h.audits[0]).toMatchObject({ action: 'server.shell_exec', status: 'success', serverId: 'srv1' });
    expect(h.audits[0].details).toBe('deploy: cmd /c exit 7');
    expect(JSON.stringify(h.audits[0])).not.toContain('LASTEXITCODE');
    const data = (await res.json()).data;
    expect(data).toMatchObject({ output: 'out', error: '', exitCode: 0, timedOut: false, account: 'deploy' });
  });

  it('reports a non-zero exit code from the host as a failed audit entry', async () => {
    h.result = { stdout: '', stderr: 'nope', exitCode: 7, timedOut: false, durationMs: 1 };
    const res = await exec('cmd /c exit 7');
    expect((await res.json()).data.exitCode).toBe(7);
    expect(h.audits[0]).toMatchObject({ action: 'server.exec', status: 'failure' });
  });
});

describe('the REST exec routes on a POSIX host', () => {
  beforeEach(() => { h.platform = 'linux'; });

  it('sends the command byte for byte on the service account', async () => {
    const command = `  echo 'a  b' | cat ; id  `;
    const res = await exec(command);
    expect(res.status).toBe(200);
    expect(h.serviceRuns[0].command).toBe(`echo 'a  b' | cat ; id`);
    expect(h.audits[0].details).toBe(`echo 'a  b' | cat ; id`);
  });

  it('sends the command byte for byte on the shell account', async () => {
    const res = await shellExec(`printf '%s\\n' 'héllo ✓'`);
    expect(res.status).toBe(200);
    expect(h.shellRuns[0].command).toBe(`printf '%s\\n' 'héllo ✓'`);
    expect(h.audits[0].details).toBe(`deploy: printf '%s\\n' 'héllo ✓'`);
  });
});
