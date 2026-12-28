/**
 * DELETE /api/servers/{id}: Full access may delete any server; everyone else may delete only a server they added
 * themselves, and only with `servers.provision` plus `servers.view` on that server. `hasPermission` is real here,
 * with the database reads behind it mocked, so these tests cover the wiring, not a stub.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Grant = { permission: string; scope: { type: string; id?: string }; effect?: 'allow' | 'deny' };
type Stored = { id: string; name: string; created_by: string | null; shell_key_id: string | null };

const h = vi.hoisted(() => ({
  principal: { userId: 'u1', username: 'admin', role: 'admin', authType: 'session' } as Record<string, unknown>,
  grants: [] as Grant[],
  servers: new Map<string, Stored>(),
  batches: [] as unknown[][],
  audit: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/auth/middleware', async () => {
  const { NextResponse } = await import('next/server');
  return {
    requireAuth: async () => h.principal,
    requireLevel: async (_request: unknown, level: string) => (level === 'admin' && h.principal.role !== 'admin'
      ? NextResponse.json({ data: null, error: { message: 'Insufficient permissions: requires "Full access" access', code: 'FORBIDDEN' } }, { status: 403 })
      : h.principal),
    clientIp: () => '203.0.113.9',
  };
});
// The real permission logic runs; only its database reads are replaced.
vi.mock('@/lib/permissions/store', () => ({
  registeredPermissionDefs: async () => [],
  serverContext: async (id: string) => ({ id, groupIds: [] }),
  allServerContexts: async () => Array.from(h.servers.values()).map(s => ({ id: s.id, groupIds: [] })),
  loadGroupGrants: async () => h.grants,
}));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async (entry: Record<string, unknown>) => { h.audit.push(entry); },
  AuditActions: { SERVER_CREATE: 'server.create', SERVER_DELETE: 'server.delete' },
}));
vi.mock('@/lib/ssh/connection-pool', () => ({ sshPool: { drainServer: async () => undefined } }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (r: { columns?: string[]; values?: unknown[][] }) =>
    (r.values ?? []).map(v => Object.fromEntries((r.columns ?? []).map((c, i) => [c, v[i]]))),
  rqlite: {
    query: async (sql: string, params: unknown[] = []) => {
      if (/FROM servers WHERE name = \? COLLATE NOCASE/.test(sql)) {
        const wanted = String(params[0] ?? '').toLowerCase();
        return { values: Array.from(h.servers.values()).some(s => s.name.toLowerCase() === wanted) ? [[1]] : [] };
      }
      if (/poller.default_interval_sec/.test(sql)) return { values: [['15']] };
      if (/SELECT created_by, shell_key_id FROM servers WHERE id = \?/.test(sql)) {
        const s = h.servers.get(String(params[0]));
        return { values: s ? [[s.created_by, s.shell_key_id]] : [] };
      }
      if (/SELECT shell_key_id FROM servers WHERE id = \?/.test(sql)) {
        const s = h.servers.get(String(params[0]));
        return { values: s ? [[s.shell_key_id]] : [] };
      }
      return { values: [] };
    },
    execute: async (sql: string, params: unknown[] = []) => {
      if (/INSERT INTO servers/.test(sql)) {
        h.servers.set(String(params[0]), {
          id: String(params[0]),
          name: String(params[1]),
          shell_key_id: (params[7] as string) ?? null,
          created_by: params[15] == null ? null : String(params[15]),
        });
      }
      return {};
    },
    executeBatch: async (statements: unknown[]) => {
      h.batches.push(statements);
      for (const s of statements as { sql: string; params?: unknown[] }[]) {
        if (/^DELETE FROM servers WHERE id=\?/.test(s.sql) && s.params) h.servers.delete(String(s.params[0]));
      }
    },
  },
}));

import { POST as serversPOST } from '@/app/api/servers/route';
import { DELETE as serversDELETE } from './route';

const createServer = (body: Record<string, unknown> = {}) => serversPOST(new NextRequest('https://bosun.test/api/servers', {
  method: 'POST', body: JSON.stringify({ name: 'lab1', hostname: 'lab1.test', ssh_user: 'bosun-svc', platform: 'linux', ...body }),
}));
const deleteServer = (serverId: string) => serversDELETE(
  new NextRequest(`https://bosun.test/api/servers/${serverId}`, { method: 'DELETE' }),
  { params: Promise.resolve({ serverId }) },
);

const admin = () => {
  h.principal = { userId: 'u1', username: 'admin', role: 'admin', authType: 'session' };
  h.grants = [];
};
const viewer = (granted: boolean, extraGrants: Grant[] = [], key = 'k1') => {
  h.principal = { userId: `apikey:${key}`, username: `lab-${key}`, role: 'viewer', authType: 'api_key', apiKeyId: key };
  h.grants = [...(granted ? [{ permission: 'servers.provision', scope: { type: 'all' } } as Grant] : []), ...extraGrants];
};

const seeded = (createdBy: string | null, id = 'srv1', name = 'lab1'): Stored => {
  const row: Stored = { id, name, created_by: createdBy, shell_key_id: null };
  h.servers.set(id, row);
  return row;
};

beforeEach(() => {
  h.servers = new Map();
  h.batches = [];
  h.audit = [];
  h.grants = [];
  admin();
});

describe('DELETE /api/servers/{id}: Full access', () => {
  it('deletes any server, including one another principal added, with no deleted_own detail', async () => {
    seeded(JSON.stringify({ type: 'api_key', id: 'apikey:k1', name: 'lab-k1' }));
    const res = await deleteServer('srv1');

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ success: true });
    expect(h.batches).toHaveLength(1);
    expect(h.servers.has('srv1')).toBe(false);
    expect(h.audit.at(-1)).toMatchObject({ action: 'server.delete', status: 'success' });
    expect(h.audit.at(-1)?.details).toBeUndefined();
  });

  it('answers 404 for a server that does not exist', async () => {
    const res = await deleteServer('missing');
    expect(res.status).toBe(404);
    expect(h.batches).toEqual([]);
  });
});

describe('DELETE /api/servers/{id}: servers.provision can delete only its own server', () => {
  it('creates a server via POST and then deletes it with the same API key', async () => {
    viewer(true);
    const created = await createServer();
    expect(created.status).toBe(201);
    const { id } = (await created.json()).data;
    expect(h.servers.get(id)?.created_by).toBe(JSON.stringify({ type: 'api_key', id: 'apikey:k1', name: 'lab-k1' }));

    const res = await deleteServer(id);

    expect(res.status).toBe(200);
    expect(h.batches).toHaveLength(1);
    expect(h.servers.has(id)).toBe(false);
    expect(h.audit.at(-1)?.details).toBe(JSON.stringify({ deleted_own: true }));
  });

  it('refuses a server that a different API key added', async () => {
    seeded(JSON.stringify({ type: 'api_key', id: 'apikey:k2', name: 'lab-k2' }));
    viewer(true, [], 'k1');
    const res = await deleteServer('srv1');

    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toContain('Provision and add servers');
    expect(h.batches).toEqual([]);
  });

  it('refuses a server that an admin added', async () => {
    seeded(JSON.stringify({ type: 'user', id: 'u1', name: 'admin' }));
    viewer(true);
    const res = await deleteServer('srv1');

    expect(res.status).toBe(403);
    expect(h.batches).toEqual([]);
  });

  it('refuses a pre-migration server whose created_by is NULL and issues no delete', async () => {
    seeded(null);
    viewer(true);
    const res = await deleteServer('srv1');

    expect(res.status).toBe(403);
    expect(h.batches).toEqual([]);
    expect(h.servers.has('srv1')).toBe(true);
  });

  it('refuses even its own server when the key lacks servers.provision', async () => {
    seeded(JSON.stringify({ type: 'api_key', id: 'apikey:k1', name: 'lab-k1' }));
    viewer(false);
    const res = await deleteServer('srv1');

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({ code: 'FORBIDDEN', permission: 'servers.provision' });
    expect(h.batches).toEqual([]);
  });

  it('refuses when a group denies servers.view on that server', async () => {
    seeded(JSON.stringify({ type: 'api_key', id: 'apikey:k1', name: 'lab-k1' }));
    viewer(true, [{ permission: 'servers.view', scope: { type: 'server', id: 'srv1' }, effect: 'deny' }]);
    const res = await deleteServer('srv1');

    expect(res.status).toBe(403);
    expect(h.batches).toEqual([]);
  });

  it('answers 403 for a server that does not exist, so existence is not leaked', async () => {
    viewer(true);
    const res = await deleteServer('missing');

    expect(res.status).toBe(403);
    expect(h.batches).toEqual([]);
  });
});
