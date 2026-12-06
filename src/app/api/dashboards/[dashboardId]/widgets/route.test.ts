import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  dashboards: [] as unknown[][],
  visible: true,
  query: vi.fn(),
  execute: vi.fn(async () => ({})),
}));

vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'operator' }) }));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/permissions/effective', () => ({ serverVisible: async () => true }));
vi.mock('@/lib/widgets/visibility', () => ({
  visibleDashboards: async (_auth: unknown, rows: unknown[]) => (h.visible ? rows : []),
  visibleWidgets: async (_auth: unknown, rows: unknown[]) => rows,
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: h.query, execute: h.execute },
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) => r.values.map(v => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))),
}));
// The widget type is unknown, so a request that gets past the dashboard check stops here with a 400, never reaching the insert.
vi.mock('@/components/widgets/registry-loader', () => ({ resolveWidgetDefinition: async () => null, supportsPlatform: () => true }));
vi.mock('@/lib/widgets/package-api-level', () => ({ widgetTypeApiProblem: async () => null }));

import { POST } from './route';

const post = (dashboardId: string) => POST(
  new NextRequest(`https://bosun.test/api/dashboards/${dashboardId}/widgets`, { method: 'POST', body: JSON.stringify({ widget_type: 'os_info', server_id: 's1' }) }),
  { params: Promise.resolve({ dashboardId }) },
);

beforeEach(() => {
  h.visible = true;
  h.dashboards = [];
  h.execute.mockClear();
  h.query.mockReset();
  h.query.mockImplementation(async (sql: string) => (/FROM dashboards/.test(sql) ? { columns: ['id', 'name'], values: h.dashboards } : { columns: [], values: [] }));
});

describe('adding a widget to a dashboard', () => {
  it('is rejected with 404 when the dashboard does not exist, and nothing is written', async () => {
    const res = await post('missing');
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe('Dashboard not found');
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('is rejected the same way when the caller cannot see the dashboard', async () => {
    h.dashboards = [['d1', 'Hidden']];
    h.visible = false;
    const res = await post('d1');
    expect(res.status).toBe(404);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('goes on to the normal checks when the dashboard exists', async () => {
    h.dashboards = [['d1', 'Main']];
    const res = await post('d1');
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain('Unknown widget type');
  });
});
