import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GateRow } from './model';

const action = (id: string) => ({ id, permission: 'docker.containers.control', target: { kind: 'container', param: 'name' } });
const row = (over: Partial<GateRow> = {}): GateRow => ({
  id: 'g1', server_id: 's1', widget_type: 'docker_containers', resource_kind: 'container', resource_name: 'cloudflared',
  url: 'http://bosun:3042/api/health', network: '', interval_s: 30, timeout_s: 5, fail_after: 3, recover_after: 2,
  accept: '200-399', enabled: 1, consecutive_fail: 2, consecutive_ok: 0, last_checked_at: null, last_ok_at: null,
  last_result: null, held: 0, held_at: null, paused_reason: null,
  action_fail_action: 'stop', action_fail_count: 2, action_fail_notice_at: null,
  created_by_type: 'user', created_by_id: '2', created_by_name: 'bob',
  created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
  ...over,
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (r: { values?: unknown[] }) => r.values ?? [],
  rqlite: {
    query: vi.fn(async (sql: string) => sql.includes('SELECT name FROM servers') ? { values: [['dock-ubuntu']] } : { values: [] }),
    execute: vi.fn(async () => ({})),
    getStatus: vi.fn(),
  },
}));
vi.mock('@/lib/audit/logger', async importActual => {
  const actual = await importActual<typeof import('@/lib/audit/logger')>();
  return { ...actual, logAudit: vi.fn() };
});
vi.mock('@/lib/notifications/store', () => ({ notify: vi.fn(async () => ({})) }));
vi.mock('@/lib/permissions/authorize', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@/lib/access/requester', () => ({ requesterPayload: vi.fn(async () => ({ userId: '2', username: 'bob', role: 'admin' })) }));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: vi.fn(async () => ({
    type: 'docker_containers',
    spec: {
      reachability: { check: 'reachability_check', start: 'start', stop: 'stop', target: 'container' },
      datasets: { reachability_check: { permission: 'docker.view', target: { kind: 'container', param: 'container' } } },
      actions: [action('stop'), action('start')],
    },
  })),
  loadDataset: vi.fn(async () => ({ data: { container_state: 'running', ok: false, status: 502, error: null, ms: 3, resolved_via: null } })),
}));
vi.mock('@/lib/widgets/runtime/run-action', () => ({
  runWidgetAction: vi.fn(async () => new Response(JSON.stringify({ error: { message: 'docker refused the stop' } }), { status: 500 })),
}));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({ resolveTarget: vi.fn(async () => ({})) }));

import { rqlite } from '@/lib/db/rqlite-client';
import { notify } from '@/lib/notifications/store';
import { runGate } from './engine';

beforeEach(() => { vi.clearAllMocks(); });

describe('a gate whose stop action fails', () => {
  it('rings once on the third consecutive failed stop and records the count', async () => {
    await runGate(row());
    expect(vi.mocked(notify)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notify).mock.calls[0][0]).toMatchObject({
      title: 'cloudflared on dock-ubuntu: could not stop',
      message: expect.stringContaining('docker refused the stop'),
    });
    const update = vi.mocked(rqlite.execute).mock.calls.find(c => String(c[0]).includes('action_fail_count'))!;
    expect(update[1]).toEqual(expect.arrayContaining(['stop', 3]));
    expect((update[1] as unknown[])[8]).toBe(3);
  });

  it('does not ring again later that day', async () => {
    await runGate(row({ action_fail_count: 3, action_fail_notice_at: new Date().toISOString() }));
    expect(vi.mocked(notify)).not.toHaveBeenCalled();
  });
});
