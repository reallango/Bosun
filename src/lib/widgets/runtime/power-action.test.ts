import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

const state = vi.hoisted(() => ({
  calls: [] as unknown[][],
  outcome: { ok: true, action: 'restart' } as { ok: boolean; action?: string; response?: NextResponse },
  executed: [] as unknown[][],
}));

vi.mock('@/lib/servers/power', () => ({
  performServerPower: async (...args: unknown[]) => { state.calls.push(args); return state.outcome; },
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { execute: async (...args: unknown[]) => { state.executed.push(args); }, query: async () => ({ values: [] }) },
}));
vi.mock('@/lib/audit/logger', () => ({ logAudit: async () => undefined, AuditActions: { WIDGET_ACTION: 'widget.action' } }));

import { runWidgetAction } from './run-action';

const auth = { userId: 'u1', role: 'operator', authType: 'session' } as never;
const action = {
  id: 'restart_now', label: 'Restart now', permission: 'power.restart', kind: 'power', power: 'restart',
  as: 'service', command: '', params: {}, timeoutSec: 30,
  confirm: { title: 'Restart {server.name}?', destructive: true }, result: 'toast', after: 'none',
} as never;
const loaded = { type: 'updates', packageId: 'updates', spec: { actions: [action] }, network: [], credentials: [] } as never;

beforeEach(() => {
  state.calls = [];
  state.outcome = { ok: true, action: 'restart' };
  state.executed = [];
});

describe('a widget power action', () => {
  it('goes through the shared server restart with the confirmation and asks the poller to look again', async () => {
    const res = await runWidgetAction(auth, 's1', loaded, action, { confirm: true }, { ip: '10.0.0.5' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { success: true, action: 'restart' } });
    expect(state.calls).toEqual([[auth, 's1', 'restart', true, '10.0.0.5']]);
    expect(state.executed).toEqual([['UPDATE servers SET poll_requested_at = ? WHERE id = ?', [expect.any(Number), 's1']]]);
  });

  it('returns the shared path refusal unchanged (denied or sudo required)', async () => {
    const denied = NextResponse.json({ error: { message: 'Passwordless sudo is required for the SSH user', code: 'SUDO_REQUIRED' } }, { status: 412 });
    state.outcome = { ok: false, response: denied };
    const res = await runWidgetAction(auth, 's1', loaded, action, { confirm: true });
    expect(res.status).toBe(412);
    expect(await res.json()).toMatchObject({ error: { code: 'SUDO_REQUIRED' } });
    expect(state.executed).toEqual([]);
  });
});
