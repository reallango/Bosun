import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  type: 'custom' as string | null,
  query: vi.fn(),
  execute: vi.fn(async () => ({})),
  executeBatch: vi.fn(async () => ({})),
}));

vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'admin' }) }));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/widgets/visibility', () => ({ visibleDashboards: async (_a: unknown, rows: unknown[]) => rows, visibleWidgets: async (_a: unknown, rows: unknown[]) => rows }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: h.query, execute: h.execute, executeBatch: h.executeBatch },
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) => r.values.map(v => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))),
}));

import { DELETE } from './route';

const del = (id: string) => DELETE(new NextRequest(`https://bosun.test/api/dashboards/${id}`, { method: 'DELETE' }), { params: Promise.resolve({ dashboardId: id }) });

beforeEach(() => {
  h.type = 'custom';
  h.execute.mockClear();
  h.executeBatch.mockClear();
  h.query.mockReset();
  h.query.mockImplementation(async () => ({ columns: ['type'], values: h.type ? [[h.type]] : [] }));
});

describe('deleting a dashboard', () => {
  it('deletes its widgets and the dashboard together, in one transaction', async () => {
    const res = await del('d1');
    expect(res.status).toBe(200);
    expect(h.executeBatch).toHaveBeenCalledTimes(1);
    const [stmts, opts] = h.executeBatch.mock.calls[0] as unknown as [{ sql: string; params: unknown[] }[], { transaction: boolean }];
    expect(stmts).toEqual([
      { sql: 'DELETE FROM widgets WHERE dashboard_id=?', params: ['d1'] },
      { sql: 'DELETE FROM dashboards WHERE id=?', params: ['d1'] },
    ]);
    expect(opts).toEqual({ transaction: true });
  });

  it('refuses the home and server dashboards and deletes nothing', async () => {
    for (const type of ['home', 'server']) {
      h.type = type;
      expect((await del('d1')).status).toBe(400);
    }
    expect(h.executeBatch).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('is a 404 for a dashboard that does not exist, and nothing is written', async () => {
    h.type = null;
    expect((await del('gone')).status).toBe(404);
    expect(h.executeBatch).not.toHaveBeenCalled();
  });
});
