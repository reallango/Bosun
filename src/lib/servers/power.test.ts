import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

const state = vi.hoisted(() => ({
  denied: null as NextResponse | null,
  found: true,
  platform: 'linux',
  run: { stdout: 'BOSUN_SCHEDULED', stderr: '', exitCode: 0, timedOut: false } as { stdout: string; stderr: string; exitCode: number; timedOut: boolean },
  command: '',
  commands: [] as string[],
  audited: [] as { action?: string; status: string; details: string }[],
  rateAllowed: true,
  /** The widget instances of the server: a guard applies when one of them is here and its type declares a guard. */
  widgets: [] as { id: string; widget_type: string; config: string; display_name: string }[],
  /** What the guard script does; null means the server has no guard. */
  guard: null as null | (() => unknown),
  guardRuns: 0,
  permission: true,
  /** The widgets query throws, as a database that is down does. */
  widgetsThrow: false,
}));

vi.mock('@/lib/permissions/authorize', () => ({
  requirePermission: async () => state.denied,
  hasPermission: async () => state.permission,
}));
vi.mock('@/lib/db/rqlite-client', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/db/rqlite-client')>();
  return {
    ...actual,
    rqlite: {
      query: async (sql: string, params: unknown[] = []) => {
        if (/FROM widgets w JOIN custom_widgets/.test(sql)) {
          if (state.widgetsThrow) throw new Error('rqlite: no leader');
          return {
            columns: ['id', 'widget_type', 'config', 'display_name', 'spec', 'enabled'],
            values: state.widgets.map(w => [
              w.id, w.widget_type, w.config, w.display_name,
              // The stored spec of the type: what the busy guard reads to tell "no guard" from "could not load".
              JSON.stringify({ version: 2, scripts: { busy: { as: 'service', params: {} } }, guard: { script: 'busy' } }), 1,
            ]),
          };
        }
        if (/SELECT id, name, hostname, platform, os_type, os_version FROM servers/.test(sql)) {
          return state.found
            ? { columns: ['id', 'name', 'hostname', 'platform', 'os_type', 'os_version'], values: [['s1', 'tower', 'tower.lan', state.platform, state.platform, '1']] }
            : { columns: [], values: [] };
        }
        if (/SELECT name FROM servers/.test(sql)) return { columns: ['name'], values: [['tower']] };
        void params;
        return { columns: ['platform'], values: state.found ? [[state.platform]] : [] };
      },
    },
  };
});

// The guard runs a real package script on the host; here the host is a function per test.
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async () => (state.guard ? {
    type: 'parity', packageId: 'parity', network: [], credentials: [],
    spec: {
      version: 2, data: { source: 'command', script: 'probe', as: 'service' }, view: { type: 'text' }, actions: [],
      scripts: { busy: { as: 'service', timeoutSec: 5, params: {} }, probe: { as: 'service', params: {} } },
      guard: { script: 'busy' },
    },
  } : null),
  runScript: async () => { state.guardRuns += 1; return state.guard!(); },
}));
vi.mock('@/lib/ssh/connection-pool', () => ({
  runOnServerId: async (_id: string, command: string) => { state.command = command; state.commands.push(command); return state.run; },
}));
vi.mock('@/lib/utils/rate-limiter', () => ({ consumeActionRateLimit: () => ({ allowed: state.rateAllowed }) }));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async (entry: { action?: string; status: string; details: string }) => { state.audited.push(entry); },
  AuditActions: { SERVER_POWER: 'server.power', WIDGET_ACTION: 'widget.action' },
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
  state.commands = [];
  state.audited = [];
  state.rateAllowed = true;
  state.widgets = [];
  state.guard = null;
  state.guardRuns = 0;
  state.permission = true;
  state.widgetsThrow = false;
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

/** A server with one enabled widget instance whose type offers a guard. */
function withGuard(run: () => unknown) {
  state.guard = run;
  state.widgets = [{ id: 'w1', widget_type: 'parity', config: '{}', display_name: 'Parity check' }];
}

const answer = (stdout: string, over: Record<string, unknown> = {}) => ({ stdout, stderr: '', exitCode: 0, timedOut: false, ...over });

describe('performServerPower and the busy guard', () => {
  it('sends exactly one SSH command and asks nothing when the server has no guard', async () => {
    const outcome = await performServerPower(auth, 's1', 'restart', true);
    expect(outcome).toEqual({ ok: true, action: 'restart' });
    expect(state.commands).toHaveLength(1);
    expect(state.guardRuns).toBe(0);
  });

  it('runs when the guard says the host is not busy', async () => {
    withGuard(() => answer('{"busy": false}'));
    expect(await performServerPower(auth, 's1', 'restart', true)).toEqual({ ok: true, action: 'restart' });
    expect(state.guardRuns).toBe(1);
    expect(state.commands).toHaveLength(1);
    expect(state.command).toContain('systemctl reboot');
  });

  const refused = async (run: () => unknown) => {
    withGuard(run);
    const outcome = await performServerPower(auth, 's1', 'restart', true);
    if (outcome.ok) throw new Error('expected a refusal');
    const r = await body(outcome.response);
    // Nothing ran on the host: the power command was never sent.
    expect(state.commands).toEqual([]);
    expect(state.audited.at(-1)).toMatchObject({ action: 'server.power', status: 'failure' });
    return r;
  };

  it('refuses a busy host with 409 HOST_BUSY and its reason', async () => {
    const r = await refused(() => answer('{"busy": true, "reason": "The parity check is 62% done.", "label": "Parity check"}'));
    expect(r.status).toBe(409);
    expect(r.json.error).toMatchObject({ code: 'HOST_BUSY', message: 'Parity check is busy: The parity check is 62% done.' });
    expect(JSON.parse(state.audited.at(-1)!.details)).toMatchObject({
      action: 'restart', busy_override: false,
      blockers: [{ widget: 'parity', state: 'busy', reason: 'The parity check is 62% done.' }],
    });
  });

  it('refuses an unknown answer with 409 HOST_BUSY_UNKNOWN', async () => {
    for (const run of [
      () => answer('{"busy": null}'),
      () => answer('not json at all'),
      () => answer('', { exitCode: 2, stderr: 'mdadm: no array' }),
      () => answer('', { timedOut: true }),
      () => { throw new Error('Connection lost'); },
    ]) {
      state.commands = [];
      state.audited = [];
      const r = await refused(run);
      expect(r.status).toBe(409);
      expect(r.json.error.code).toBe('HOST_BUSY_UNKNOWN');
      expect(r.json.error.message).toMatch(/^Parity check could not tell whether the host is busy: /);
    }
  });

  it('honours an override from an admin with the permission and the right name', async () => {
    withGuard(() => answer('{"busy": true, "reason": "checking"}'));
    const adminAuth = { userId: 'u1', username: 'Ada', role: 'admin', authType: 'session' } as never;
    const outcome = await performServerPower(adminAuth, 's1', 'restart', true, undefined, {
      allowOverride: true, overrideBusy: true, overrideText: 'tower',
    });
    expect(outcome).toEqual({ ok: true, action: 'restart' });
    expect(JSON.parse(state.audited[0].details)).toMatchObject({
      busy_override: true, blockers: [{ widget: 'parity', state: 'busy', reason: 'checking' }],
    });
    expect(state.audited.at(-1)).toMatchObject({ status: 'success' });
  });

  it('refuses the override with the wrong name, from an operator, and from an API key', async () => {
    withGuard(() => answer('{"busy": true}'));
    const adminAuth = { userId: 'u1', username: 'Ada', role: 'admin', authType: 'session' } as never;
    const wrong = await performServerPower(adminAuth, 's1', 'restart', true, undefined, { allowOverride: true, overrideBusy: true, overrideText: 'towerr' });
    if (wrong.ok) throw new Error('expected a refusal');
    expect((await body(wrong.response)).json.error.code).toBe('OVERRIDE_TEXT_MISMATCH');

    const operator = await performServerPower(auth, 's1', 'restart', true, undefined, { allowOverride: true, overrideBusy: true, overrideText: 'tower' });
    if (operator.ok) throw new Error('expected a refusal');
    expect((await body(operator.response)).status).toBe(403);

    const keyAuth = { userId: 'apikey:1', username: 'key', role: 'admin', authType: 'api_key' } as never;
    const key = await performServerPower(keyAuth, 's1', 'restart', true, undefined, { allowOverride: true, overrideBusy: true, overrideText: 'tower' });
    if (key.ok) throw new Error('expected a refusal');
    expect((await body(key.response)).json.error.code).toBe('OVERRIDE_NOT_ALLOWED');
    expect(state.commands).toEqual([]);
  });

  it('refuses when the instances cannot be read, so a database failure never lets the restart through', async () => {
    withGuard(() => answer('{"busy": false}'));
    state.widgetsThrow = true;
    const outcome = await performServerPower(auth, 's1', 'restart', true);
    if (outcome.ok) throw new Error('expected a refusal');
    const r = await body(outcome.response);
    expect(r.status).toBe(500);
    expect(r.json.error.message).toMatch(/no leader/);
    expect(state.commands).toEqual([]);
    expect(state.guardRuns).toBe(0);
  });

  it('asks the guard after the rate limit, so a limited request costs no check on the host', async () => {
    withGuard(() => answer('{"busy": false}'));
    state.rateAllowed = false;
    const outcome = await performServerPower(auth, 's1', 'restart', true);
    if (outcome.ok) throw new Error('expected a refusal');
    expect((await body(outcome.response)).status).toBe(429);
    expect(state.guardRuns).toBe(0);
    expect(state.commands).toEqual([]);
  });
});
