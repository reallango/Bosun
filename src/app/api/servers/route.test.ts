import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => {
  const state = {
    names: [] as string[],
    uniqueError: null as Error | null,
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (/FROM servers WHERE name = \? COLLATE NOCASE/.test(sql)) {
        const wanted = String(params?.[0] ?? '').toLowerCase();
        return { columns: ['1'], types: ['text'], values: state.names.filter(n => n.toLowerCase() === wanted).map(() => [1]) };
      }
      return { columns: [], types: [], values: [] };
    }),
    execute: vi.fn(async (sql: string, params?: unknown[]) => {
      if (/INSERT INTO servers/.test(sql)) {
        if (state.uniqueError) throw state.uniqueError;
        state.names.push(String(params?.[1]));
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
vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'admin' }),
  requireLevel: async () => ({ userId: 'u1', username: 'u', role: 'admin' }),
}));
vi.mock('@/lib/audit/logger', () => ({ logAudit: h.logAudit, AuditActions: { SERVER_CREATE: 'server.create' } }));

import { POST } from './route';
import { restTools } from '@/lib/mcp/rest-tools';

const create = (body: Record<string, unknown>) => POST(new NextRequest('https://bosun.test/api/servers', {
  method: 'POST', body: JSON.stringify(body),
}));

const server = { name: 'sw-host1', hostname: 'sw-host1.test', ssh_user: 'root' };

beforeEach(() => {
  h.names = [];
  h.uniqueError = null;
  h.query.mockClear();
  h.execute.mockClear();
  h.logAudit.mockClear();
});

describe('POST /api/servers duplicate names', () => {
  it('answers 409 NAME_TAKEN when the name is already taken, case-insensitively, before inserting', async () => {
    h.names = ['sw-host1'];
    const res = await create({ ...server, name: 'SW-HOST1' });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({ message: 'A server with that name already exists', code: 'NAME_TAKEN' });
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('answers 409 NAME_TAKEN when the unique constraint fires despite the pre-check', async () => {
    h.uniqueError = new Error('UNIQUE constraint failed: servers.name');
    const res = await create(server);

    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({ message: 'A server with that name already exists', code: 'NAME_TAKEN' });
  });

  it('still creates a server whose name is free', async () => {
    const res = await create(server);

    expect(res.status).toBe(201);
    expect((await res.json()).data).toMatchObject({ name: 'sw-host1', hostname: 'sw-host1.test' });
    expect(h.names).toEqual(['sw-host1']);
  });
});

describe('the MCP server tools use the same routes', () => {
  it('maps server_create and server_update to the servers routes', () => {
    const tools = Object.fromEntries(restTools().map(t => [t.name, t]));
    expect(tools.server_create?.routes).toEqual(['POST servers']);
    expect(tools.server_update?.routes).toEqual(['PATCH servers/[serverId]']);
  });
});
