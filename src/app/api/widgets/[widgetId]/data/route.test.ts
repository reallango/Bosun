import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  widget: { id: 'w1', server_id: 's1', widget_type: 'metrics_chart', config: JSON.stringify({ metrics: ['mem.used_pct'] }) } as Record<string, unknown>,
  loadRuntimeData: vi.fn(async () => ({ data: [], collectedAt: 1 })),
}));

vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'admin' }) }));
vi.mock('@/lib/permissions/authorize', () => ({ hasPermission: async () => true, requirePermission: async () => null }));
vi.mock('@/lib/permissions/effective', () => ({ serverVisible: async () => true }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async (sql: string) => sql.includes('FROM widgets')
      ? { values: [[h.widget.id, h.widget.server_id, h.widget.widget_type, h.widget.config]] }
      : { values: [['s1', 'server', 'host', 'linux', 'linux', '1', 1, null, null, 30]] },
  },
  rowsToObjects: (r: { values: unknown[][] }) => r.values.map(v => ({
    id: v[0], server_id: v[1], widget_type: v[2], config: v[3],
    name: v[1], hostname: v[2], platform: v[3], os_type: v[4], os_version: v[5], is_online: v[6], last_seen: v[7], last_error: v[8], poll_interval_sec: v[9],
  })),
}));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async () => ({ type: 'metrics_chart', packageId: 'metrics_chart', spec: { version: 2, data: {}, looks: undefined }, network: [], credentials: [] }),
  loadRuntimeData: h.loadRuntimeData,
  RuntimeError: class RuntimeError extends Error {},
}));
vi.mock('@/lib/widgets/package-api-level', () => ({ widgetTypeApiProblem: async () => null }));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({ viewFilter: async () => 'all', filterRows: (rows: unknown) => rows }));

import { GET } from './route';

describe('GET /api/widgets/:id/data', () => {
  it('returns the saved config with cached data, so a settings reload needs no live poll', async () => {
    h.loadRuntimeData.mockClear();
    const res = await GET(new NextRequest('https://bosun.test/api/widgets/w1/data'), { params: Promise.resolve({ widgetId: 'w1' }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.config.metrics).toEqual(['mem.used_pct']);
    expect(h.loadRuntimeData).toHaveBeenCalledWith('s1', expect.anything(), false, { metrics: ['mem.used_pct'] }, 'w1');
  });
});
