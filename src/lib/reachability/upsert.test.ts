import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GateRow } from './model';

const row = (): GateRow => ({
  id: 'g1', server_id: 's1', widget_type: 'docker_containers', resource_kind: 'container', resource_name: 'cloudflared',
  url: 'http://bosun:3042/api/health', network: 'net1', interval_s: 30, timeout_s: 5, fail_after: 3, recover_after: 2,
  accept: '200-399', enabled: 1, consecutive_fail: 4, consecutive_ok: 2, last_checked_at: null, last_ok_at: null,
  last_result: null, held: 0, held_at: null, paused_reason: 'The creator lost permission',
  action_fail_action: 'stop', action_fail_count: 2, action_fail_notice_at: null,
  created_by_type: 'user', created_by_id: '1', created_by_name: 'ana',
  created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (r: { values?: unknown[] }) => r.values ?? [],
  rqlite: {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM container_gates')) return { values: [row()] };
      if (sql.includes('SELECT 1 FROM servers')) return { values: [[1]] };
      if (sql.includes('SELECT id, name FROM servers')) return { values: [{ id: 's1', name: 'dock-ubuntu' }] };
      return { values: [] };
    }),
    execute: vi.fn(async () => ({})),
  },
}));
vi.mock('@/lib/audit/logger', async importActual => {
  const actual = await importActual<typeof import('@/lib/audit/logger')>();
  return { ...actual, logAudit: vi.fn() };
});
vi.mock('@/lib/permissions/authorize', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@/lib/permissions/effective', () => ({
  serverVisible: vi.fn(async () => true),
  visibleServerIds: vi.fn(async () => '*'),
}));
vi.mock('@/lib/access/requests', () => ({
  requesterOf: (v: { userId: string; username: string }) => ({ type: 'user', id: String(v.userId), name: v.username }),
}));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: vi.fn(async () => ({
    type: 'docker_containers',
    spec: {
      reachability: { check: 'reachability_check', start: 'start', stop: 'stop', target: 'container' },
      datasets: { reachability_check: { permission: 'docker.view', target: { kind: 'container', param: 'container' } } },
      actions: [
        { id: 'stop', permission: 'docker.containers.control', target: { kind: 'container', param: 'name' } },
        { id: 'start', permission: 'docker.containers.control', target: { kind: 'container', param: 'name' } },
      ],
    },
  })),
  loadDataset: vi.fn(),
}));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({ resolveTarget: vi.fn(async () => ({})) }));

import { rqlite } from '@/lib/db/rqlite-client';
import { upsertGate } from './service';

const viewer = { userId: '2', username: 'bob', role: 'admin', authType: 'session' } as never;
const params = (): unknown[] => {
  const call = vi.mocked(rqlite.execute).mock.calls.find(c => String(c[0]).startsWith('UPDATE container_gates'));
  if (!call) throw new Error('no update');
  return call[1] as unknown[];
};

beforeEach(() => { vi.clearAllMocks(); });

describe('saving an existing gate', () => {
  it('makes the person saving it the creator, even when only it is re-enabled', async () => {
    await upsertGate(viewer, 's1', 'cloudflared', { enabled: true });
    const p = params();
    expect(p.slice(11, 14)).toEqual(['user', '2', 'bob']);
    expect(p[15]).toBe(1);
  });

  it('keeps the counters when the check itself did not change', async () => {
    await upsertGate(viewer, 's1', 'cloudflared', { enabled: true, interval_s: 60 });
    const p = params();
    expect(p.slice(9, 11)).toEqual([4, 2]);
  });

  it('resets both counters when the url, network or accept changes', async () => {
    for (const change of [{ url: 'http://bosun:3042/other' }, { network: 'net2' }, { accept: '200' }]) {
      vi.mocked(rqlite.execute).mockClear();
      await upsertGate(viewer, 's1', 'cloudflared', change);
      expect(params().slice(9, 11), JSON.stringify(change)).toEqual([0, 0]);
    }
  });
});
