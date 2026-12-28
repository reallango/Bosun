import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => {
  const state = {
    servers: [] as Array<{ id: string; name: string }>,
    uniqueError: null as Error | null,
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (/FROM servers WHERE name = \? COLLATE NOCASE AND id <> \?/.test(sql)) {
        const wanted = String(params?.[0] ?? '').toLowerCase();
        const rows = state.servers.filter(s => s.id !== String(params?.[1]) && s.name.toLowerCase() === wanted);
        return { columns: ['1'], types: ['text'], values: rows.map(() => [1]) };
      }
      if (/FROM servers WHERE id = \?/.test(sql)) {
        const row = state.servers.find(s => s.id === String(params?.[0]));
        return row
          ? { columns: ['id', 'name'], types: ['text', 'text'], values: [[row.id, row.name]] }
          : { columns: ['id', 'name'], types: ['text', 'text'], values: [] };
      }
      return { columns: [], types: [], values: [] };
    }),
    execute: vi.fn(async (sql: string, params?: unknown[]) => {
      if (/UPDATE servers SET/.test(sql)) {
        if (state.uniqueError) throw state.uniqueError;
        const row = state.servers.find(s => s.id === String(params?.[params.length - 1]));
        // name is the only field these tests update, so it is always the first bound value.
        if (row && sql.includes('name = ?')) row.name = String(params?.[0]);
      }
      return { last_insert_id: '0', rows_affected: 1 };
    }),
    logAudit: vi.fn(async (_entry: unknown) => undefined),
  };
  return state;
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: h.query, execute: h.execute },
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) =>
    r.values.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
}));
vi.mock('@/lib/auth/middleware', () => ({ requireLevel: async () => ({ userId: 'u1', username: 'u', role: 'admin' }) }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: h.logAudit, AuditActions: { SERVER_UPDATE: 'server.update' } }));
vi.mock('@/lib/ssh/connection-pool', () => ({ sshPool: { drainServer: vi.fn() } }));

import { PATCH } from './route';

const params = { params: Promise.resolve({ serverId: 's1' }) };
const patch = (body: Record<string, unknown>) => PATCH(new NextRequest('https://bosun.test/api/servers/s1', {
  method: 'PATCH', body: JSON.stringify(body),
}), params);

beforeEach(() => {
  h.servers = [{ id: 's1', name: 'host' }, { id: 's2', name: 'sw-host1' }];
  h.uniqueError = null;
  h.query.mockClear();
  h.execute.mockClear();
  h.logAudit.mockClear();
});

describe('PATCH /api/servers/[serverId] duplicate names', () => {
  it('answers 409 NAME_TAKEN when renaming to an existing name, case-insensitively', async () => {
    const res = await patch({ name: 'SW-HOST1' });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({ message: 'A server with that name already exists', code: 'NAME_TAKEN' });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('answers 409 NAME_TAKEN when the unique constraint fires despite the pre-check', async () => {
    h.uniqueError = new Error('UNIQUE constraint failed: servers.name');
    const res = await patch({ name: 'sw-host1' });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({ message: 'A server with that name already exists', code: 'NAME_TAKEN' });
  });

  it('allows renaming a server to its own name in another case', async () => {
    const res = await patch({ name: 'HOST' });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ id: 's1', name: 'HOST' });
  });
});
