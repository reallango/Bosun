/** `metrics_history` asks this route; a server id that does not exist must be a 404, not an empty history. */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  servers: [] as string[],
  listMetrics: vi.fn(async () => ['cpu.usage']),
  querySeries: vi.fn(async () => ({ series: [] })),
}));

vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'admin' }) }));
vi.mock('@/lib/permissions/effective', () => ({ serverVisible: async () => true }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: async (sql: string, params: unknown[]) => (sql.includes('FROM servers') ? { values: h.servers.map(id => [id]) } : { values: [] }) },
  rowsToObjects: () => [],
}));
vi.mock('@/lib/metrics/query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/metrics/query')>();
  return { ...actual, listMetrics: h.listMetrics, querySeries: h.querySeries };
});

import { GET } from './route';

const get = (qs: string) => GET(new NextRequest(`https://bosun.test/api/metrics?${qs}`));

describe('GET /api/metrics', () => {
  it('returns a not-found error for a server that does not exist', async () => {
    h.servers = [];
    const res = await get('serverId=missing');
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe('Server not found');
    expect(h.listMetrics).not.toHaveBeenCalled();
  });

  it('lists metrics for a server that exists', async () => {
    h.servers = ['srv-1'];
    const res = await get('serverId=srv-1');
    expect(res.status).toBe(200);
    expect((await res.json()).data.metrics).toHaveLength(1);
  });

  it('rejects a request without a server id', async () => {
    const res = await get('');
    expect(res.status).toBe(400);
  });

  it('passes a custom from/to window through to the history query', async () => {
    h.servers = ['srv-1'];
    h.querySeries.mockClear();
    const res = await get('serverId=srv-1&metrics=cpu.usage&from=1000&to=2000');
    expect(res.status).toBe(200);
    expect(h.querySeries).toHaveBeenCalledWith('srv-1', ['cpu.usage'], '24h', undefined, { from: 1000, to: 2000 });
  });

  it('rejects a window that is backwards or too long', async () => {
    h.servers = ['srv-1'];
    for (const qs of ['from=2000&to=1000', 'from=nope&to=2000', 'from=0&to=2000', `from=1&to=${1 + 366 * 86400}`]) {
      const res = await get(`serverId=srv-1&metrics=cpu.usage&${qs}`);
      expect(res.status, qs).toBe(400);
    }
  });
});
