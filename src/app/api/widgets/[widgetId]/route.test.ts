import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  updates: [] as { sql: string; params: unknown[] }[],
  widget: { id: 'w1', server_id: 's1', widget_type: 'docker_containers', config: '{}' } as Record<string, unknown>,
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'admin', authType: 'user' }),
}));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/widgets/visibility', () => ({
  widgetVisible: async () => true,
  visibleWidgets: async () => [h.widget],
}));
vi.mock('@/lib/widgets/config-guard-http', () => ({ denyGuardedConfigChange: async () => null }));
vi.mock('@/components/widgets/registry-loader', () => ({
  resolveWidgetDefinition: async () => ({ configSchema: [] }),
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (result: { columns: string[]; values?: unknown[][] }) =>
    (result.values ?? []).map(row => Object.fromEntries(result.columns.map((column, index) => [column, row[index]]))),
  rqlite: {
    query: async () => ({ columns: Object.keys(h.widget), values: [Object.values(h.widget)] }),
    execute: async (sql: string, params: unknown[]) => { h.updates.push({ sql, params }); },
  },
}));

import { PATCH } from './route';

const params = { params: Promise.resolve({ widgetId: 'w1' }) };
const patch = (body: Record<string, unknown>) => new NextRequest('https://bosun.test/api/widgets/w1', {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('PATCH /api/widgets/[widgetId]', () => {
  beforeEach(() => {
    h.updates = [];
    h.widget = { id: 'w1', server_id: 's1', widget_type: 'docker_containers', config: '{}' };
  });

  it('stores the orphan sweep settings as the JSON object the poller reads', async () => {
    const config = { orphan_policy: 'remove', grace_hours: 0 };
    const res = await PATCH(patch({ config }), params);

    expect(res.status).toBe(200);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0].sql).toContain('config=?');
    expect(h.updates[0].params[0]).toBe(JSON.stringify(config));
  });
});
