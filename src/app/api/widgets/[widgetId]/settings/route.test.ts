/**
 * Saving settings after a look switch: the instance adopts the look's footprints and grows an invalid current size to
 * the nearest allowed shape before anything is written.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  widget: {
    id: 'w1', server_id: 's1', widget_type: 'cpu_memory', config: '{"look":"tiles"}',
    grid_w: 16, grid_h: 12, grid_min_w: 8, grid_min_h: 6, grid_min_sizes: null as string | null,
  },
  batches: [] as { sql: string; params: unknown[] }[][],
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'admin', authType: 'user' }),
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/widgets/visibility', () => ({ widgetVisible: async () => true }));
vi.mock('@/lib/widgets/config-guard-http', () => ({ denyGuardedConfigChange: async () => null }));
vi.mock('@/components/widgets/registry-loader', () => ({
  resolveWidgetDefinition: async () => ({ configSchema: [] }),
}));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async () => ({
    spec: {
      data: { permission: 'docker.view' },
      looks: {
        default: 'tiles',
        options: [
          { id: 'tiles', label: 'Tiles' },
          { id: 'stack', label: 'Stack', min_sizes: [{ w: 6, h: 4 }, { w: 3, h: 7 }] },
        ],
      },
    },
  }),
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (result: { columns: string[]; values?: unknown[][] }) =>
    (result.values ?? []).map(row => Object.fromEntries(result.columns.map((column, index) => [column, row[index]]))),
  rqlite: {
    query: async (sql: string) => {
      if (sql.includes('SELECT min_size')) return { columns: ['min_size', 'min_sizes'], values: [['{"w":4,"h":3}', null]] };
      return {
        columns: Object.keys(h.widget),
        values: [Object.values(h.widget)],
      };
    },
    executeBatch: async (statements: { sql: string; params: unknown[] }[]) => { h.batches.push(statements); },
  },
}));

import { PUT } from './route';

const params = { params: Promise.resolve({ widgetId: 'w1' }) };
const put = (body: Record<string, unknown>) => new NextRequest('https://bosun.test/api/widgets/w1/settings', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('PUT /api/widgets/[widgetId]/settings — look with alternative footprints', () => {
  beforeEach(() => {
    h.batches = [];
    h.widget = {
      id: 'w1', server_id: 's1', widget_type: 'cpu_memory', config: '{"look":"tiles"}',
      grid_w: 16, grid_h: 12, grid_min_w: 8, grid_min_h: 6, grid_min_sizes: null,
    };
  });

  it('adopts the look options and keeps a current shape that is allowed', async () => {
    const res = await PUT(put({ config: { look: 'stack' } }), params);
    expect(res.status).toBe(200);
    const update = h.batches[0].find(statement => statement.sql.startsWith('UPDATE widgets SET'));
    expect(update?.sql).toContain('grid_min_w = ?');
    expect(update?.params).toEqual([
      JSON.stringify({ look: 'stack' }), 6, 8, 16, 12, JSON.stringify([{ w: 12, h: 8 }, { w: 6, h: 14 }]), 'w1',
    ]);
  });

  it('grows an invalid current size to the nearest allowed shape', async () => {
    h.widget.grid_w = 8;
    h.widget.grid_h = 10;
    const res = await PUT(put({ config: { look: 'stack' } }), params);
    expect(res.status).toBe(200);
    const update = h.batches[0].find(statement => statement.sql.startsWith('UPDATE widgets SET'));
    expect(update?.params).toEqual([
      JSON.stringify({ look: 'stack' }), 6, 8, 8, 14, JSON.stringify([{ w: 12, h: 8 }, { w: 6, h: 14 }]), 'w1',
    ]);
  });

  it('rejects a requested size that reaches none of the options', async () => {
    const res = await PUT(put({ config: { look: 'stack' }, grid_w: 5, grid_h: 5 }), params);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain('must reach at least one allowed size');
    expect(h.batches).toEqual([]);
  });

  it('falls back to the widget minimum when the look declares none', async () => {
    h.widget.config = '{"look":"stack"}';
    h.widget.grid_min_w = 6;
    h.widget.grid_min_h = 8;
    h.widget.grid_min_sizes = JSON.stringify([{ w: 12, h: 8 }, { w: 6, h: 14 }]);
    const res = await PUT(put({ config: { look: 'tiles' } }), params);
    expect(res.status).toBe(200);
    const update = h.batches[0].find(statement => statement.sql.startsWith('UPDATE widgets SET'));
    expect(update?.params).toEqual([
      JSON.stringify({ look: 'tiles' }), 8, 6, 16, 12, JSON.stringify([{ w: 8, h: 6 }]), 'w1',
    ]);
  });
});
