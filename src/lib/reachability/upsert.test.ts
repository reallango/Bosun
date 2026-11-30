import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GateRow } from './model';

let rowOverrides: Partial<GateRow> = {};
const row = (): GateRow => ({
  id: 'g1', server_id: 's1', widget_type: 'edge_widget', resource_kind: 'service', resource_name: 'edge',
  url: 'http://edge:3042/api/health', options: '{"network":"net1"}', interval_s: 30, timeout_s: 5, fail_after: 3, recover_after: 2,
  accept: '200-399', enabled: 1, consecutive_fail: 4, consecutive_ok: 2, last_checked_at: null, last_ok_at: null,
  last_result: null, held: 0, held_at: null, paused_reason: 'The creator lost permission',
  action_fail_action: 'stop', action_fail_count: 2, action_fail_notice_at: null,
  created_by_type: 'user', created_by_id: '1', created_by_name: 'ana',
  created_at: '2026-11-01T00:00:00.000Z', updated_at: '2026-11-01T00:00:00.000Z',
  ...rowOverrides,
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (r: { values?: unknown[] }) => r.values ?? [],
  rqlite: {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM reachability_gates')) return { values: [row()] };
      if (sql.includes('SELECT 1 FROM servers')) return { values: [[1]] };
      if (sql.includes('SELECT id, name FROM servers')) return { values: [{ id: 's1', name: 'edge-host' }] };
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
  requesterOf: (v: { userId: string; username: string; authType: string }) => ({ type: v.authType === 'api_key' ? 'api_key' : 'user', id: String(v.userId), name: v.username }),
}));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: vi.fn(async () => ({
    type: 'edge_widget',
    spec: {
      reachability: {
        target: 'service', noun: 'service', check: 'edge_check',
        state: { field: 'service_state', running: ['up'], missing: ['gone'] },
        start: 'start', stop: 'stop', options: { network: { type: 'string', pattern: '^[a-z0-9-]{1,16}$', maxLength: 16 } },
        settings: { screen: 'manage', tab: 'gates', screenLabel: 'Manage', tabLabel: 'Gates' },
        checkParam: 'name', controlParam: 'name',
      },
      datasets: { edge_check: { permission: 'edge.view', target: { kind: 'service', param: 'name' } } },
      actions: [
        { id: 'stop', permission: 'edge.control', target: { kind: 'service', param: 'name' } },
        { id: 'start', permission: 'edge.control', target: { kind: 'service', param: 'name' } },
      ],
    },
  })),
  loadDataset: vi.fn(),
}));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({ resolveTarget: vi.fn(async () => ({ kind: 'service', name: 'edge' })) }));

import { rqlite } from '@/lib/db/rqlite-client';
import { upsertGate } from './service';

const viewer = { userId: '2', username: 'bob', role: 'admin', authType: 'session' } as never;
const params = (): unknown[] => {
  const call = vi.mocked(rqlite.execute).mock.calls.find(c => String(c[0]).startsWith('UPDATE reachability_gates'));
  if (!call) throw new Error('no update');
  return call[1] as unknown[];
};

beforeEach(() => { vi.clearAllMocks(); rowOverrides = {}; });

describe('saving an existing gate', () => {
  it('makes the person saving it the creator, even when only it is re-enabled', async () => {
    await upsertGate(viewer, 's1', 'service', 'edge', { enabled: true });
    const p = params();
    expect(p.slice(11, 14)).toEqual(['user', '2', 'bob']);
    expect(p[15]).toBe(1);
  });

  it('resumes a paused gate when it is saved again without an explicit enabled flag', async () => {
    rowOverrides = { enabled: 0, paused_reason: 'The creator lost permission' };
    await upsertGate(viewer, 's1', 'service', 'edge', {});
    const p = params();
    expect(p[8]).toBe(1);
    expect(p[15]).toBe(1);
  });

  it('leaves a gate someone disabled by hand disabled when saved without an explicit enabled flag', async () => {
    rowOverrides = { enabled: 0, paused_reason: null };
    await upsertGate(viewer, 's1', 'service', 'edge', {});
    const p = params();
    expect(p[8]).toBe(0);
    expect(p[15]).toBe(0);
  });

  it('keeps the counters when the check itself did not change', async () => {
    await upsertGate(viewer, 's1', 'service', 'edge', { enabled: true, interval_s: 60 });
    const p = params();
    expect(p.slice(9, 11)).toEqual([4, 2]);
  });

  it('resets both counters when the url, an option or accept changes', async () => {
    for (const change of [{ url: 'http://edge:3042/other' }, { options: { network: 'net2' } }, { accept: '200' }]) {
      vi.mocked(rqlite.execute).mockClear();
      await upsertGate(viewer, 's1', 'service', 'edge', change);
      expect(params().slice(9, 11), JSON.stringify(change)).toEqual([0, 0]);
    }
  });

  it('stores a URL list and mode, and still accepts the old single url', async () => {
    await upsertGate(viewer, 's1', 'service', 'edge', { urls: ['http://edge:3042/a', 'http://edge:3042/b'], mode: 'any' });
    expect(params()[16]).toBe('["http://edge:3042/a","http://edge:3042/b"]');
    expect(params()[17]).toBe('any');
    vi.mocked(rqlite.execute).mockClear();
    await upsertGate(viewer, 's1', 'service', 'edge', { url: 'http://edge:3042/one' });
    expect(params()[16]).toBe('["http://edge:3042/one"]');
    expect(params()[17]).toBe('all');
  });

  it('stores the options as one JSON object and refuses another widget kind', async () => {
    await upsertGate(viewer, 's1', 'service', 'edge', { options: { network: 'net2' } });
    expect(params()[2]).toBe('{"network":"net2"}');
    await expect(upsertGate(viewer, 's1', 'vm', 'edge', { widget_type: 'edge_widget', url: 'http://edge/' }))
      .rejects.toThrow(/act on a "service", not a "vm"/);
  });
});
