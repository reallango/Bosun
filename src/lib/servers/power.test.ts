import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

const state = vi.hoisted(() => ({
  denied: null as NextResponse | null,
  found: true,
  platform: 'linux',
  run: { stdout: 'BOSUN_SCHEDULED', stderr: '', exitCode: 0, timedOut: false } as { stdout: string; stderr: string; exitCode: number; timedOut: boolean },
  command: '',
  audited: [] as { status: string; details: string }[],
  rateAllowed: true,
}));

vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => state.denied }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: async () => ({ values: state.found ? [[state.platform]] : [] }) },
}));
vi.mock('@/lib/ssh/connection-pool', () => ({
  runOnServerId: async (_id: string, command: string) => { state.command = command; return state.run; },
}));
vi.mock('@/lib/utils/rate-limiter', () => ({ consumeActionRateLimit: () => ({ allowed: state.rateAllowed }) }));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async (entry: { status: string; details: string }) => { state.audited.push(entry); },
  AuditActions: { SERVER_POWER: 'server.power' },
}));

import { performServerPower } from './power';
import { NO_SUDO_MARKER, powerCommand } from '@/lib/ssh/power';

/** The report appended to a Windows command (see PlatformAdapter.reportExitCode). */
const EXIT_REPORT = '\n\nif (-not $?) { if (Get-Variable LASTEXITCODE -ValueOnly -ErrorAction SilentlyContinue) { exit $LASTEXITCODE }; exit 1 }';

const auth = { userId: 'u1', role: 'operator', authType: 'session' } as never;
const body = async (r: NextResponse) => ({ status: r.status, json: await r.json() });

beforeEach(() => {
  state.denied = null;
  state.found = true;
  state.platform = 'linux';
  state.run = { stdout: 'BOSUN_SCHEDULED', stderr: '', exitCode: 0, timedOut: false };
  state.command = '';
  state.audited = [];
  state.rateAllowed = true;
});

describe('performServerPower', () => {
  it('runs the built-in restart with an explicit confirmation and audits it', async () => {
    const outcome = await performServerPower(auth, 's1', 'restart', true, '10.0.0.5');
    expect(outcome).toEqual({ ok: true, action: 'restart' });
    expect(state.command).toContain('systemctl reboot');
    expect(state.audited).toHaveLength(1);
    expect(state.audited[0]).toMatchObject({ status: 'success' });
    expect(JSON.parse(state.audited[0].details)).toMatchObject({ action: 'restart' });
  });

  it('sends shutdown.exe\'s own exit code on Windows, for both actions', async () => {
    state.platform = 'windows';
    const restart = await performServerPower(auth, 's1', 'restart', true);
    expect(restart).toEqual({ ok: true, action: 'restart' });
    expect(state.command).toBe('shutdown.exe /r /t 3 /c "Bosun: restart requested"' + EXIT_REPORT);

    const shutdown = await performServerPower(auth, 's1', 'shutdown', true);
    expect(shutdown).toEqual({ ok: true, action: 'shutdown' });
    expect(state.command).toBe('shutdown.exe /s /t 3 /c "Bosun: shutdown requested"' + EXIT_REPORT);
  });

  it('reports a refused shutdown.exe as 502 with its text and exit code', async () => {
    state.platform = 'windows';
    state.run = { stdout: '', stderr: 'Unable to shutdown system (1190)', exitCode: 1190, timedOut: false };
    const outcome = await performServerPower(auth, 's1', 'shutdown', true);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a failure');
    const r = await body(outcome.response);
    expect(r.status).toBe(502);
    expect(r.json.error.code).toBe('ACTION_FAILED');
    expect(r.json.error.message).toContain('1190');
    expect(JSON.parse(state.audited[0].details)).toMatchObject({ action: 'shutdown', exitCode: 1190 });
    expect(state.audited[0]).toMatchObject({ status: 'failure' });
  });

  it('leaves Linux and FreeBSD commands byte for byte as they were', async () => {
    await performServerPower(auth, 's1', 'restart', true);
    expect(state.command).toBe(powerCommand('linux', 'restart'));
    expect(state.command).not.toContain('LASTEXITCODE');

    state.platform = 'freebsd';
    await performServerPower(auth, 's1', 'shutdown', true);
    expect(state.command).toBe(powerCommand('freebsd', 'shutdown'));
    expect(state.command).not.toContain('LASTEXITCODE');
  });

  it('refuses without power.restart and never touches the host', async () => {
    state.denied = NextResponse.json({ error: { message: 'Not permitted: requires the "Restart servers" permission' } }, { status: 403 });
    const outcome = await performServerPower(auth, 's1', 'restart', true);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a refusal');
    expect((await body(outcome.response)).status).toBe(403);
    expect(state.command).toBe('');
    expect(state.audited).toEqual([]);
  });

  it('requires confirm: true', async () => {
    const outcome = await performServerPower(auth, 's1', 'restart', undefined);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a refusal');
    const r = await body(outcome.response);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('CONFIRM_REQUIRED');
    expect(state.command).toBe('');
  });

  it('surfaces a missing passwordless sudo as SUDO_REQUIRED', async () => {
    state.run = { stdout: NO_SUDO_MARKER, stderr: '', exitCode: 1, timedOut: false };
    const outcome = await performServerPower(auth, 's1', 'restart', true);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a refusal');
    const r = await body(outcome.response);
    expect(r.status).toBe(412);
    expect(r.json.error.code).toBe('SUDO_REQUIRED');
    expect(state.audited[0]).toMatchObject({ status: 'failure' });
    expect(state.audited[0].details).toContain('passwordless sudo required');
  });

  it('rejects an unknown action and an unknown server', async () => {
    const bad = await performServerPower(auth, 's1', 'reboot', true);
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error('expected a refusal');
    expect((await body(bad.response)).status).toBe(400);

    state.found = false;
    const missing = await performServerPower(auth, 's1', 'restart', true);
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error('expected a refusal');
    expect((await body(missing.response)).status).toBe(404);
  });

  it('is rate limited', async () => {
    state.rateAllowed = false;
    const outcome = await performServerPower(auth, 's1', 'restart', true);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a refusal');
    expect((await body(outcome.response)).status).toBe(429);
    expect(state.command).toBe('');
  });
});
