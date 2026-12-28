import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ inserts: [] as { sql: string; params: unknown[] }[] }));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'admin', role: 'admin' }),
  requireLevel: async () => ({ userId: 'u1', username: 'admin', role: 'admin' }),
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: () => [],
  rqlite: {
    query: async (sql: string) => (sql.includes('poller.default_interval_sec') ? { values: [['15']] } : { values: [] }),
    execute: async (sql: string, params: unknown[] = []) => { h.inserts.push({ sql, params }); return {}; },
  },
}));
vi.mock('@/lib/audit/logger', () => ({ logAudit: async () => undefined, AuditActions: { SERVER_CREATE: 'server.create', SERVER_UPDATE: 'server.update' } }));
vi.mock('@/lib/permissions/effective', () => ({ visibleServerIds: async () => '*' }));

import { POST } from './route';
import { PATCH } from './[serverId]/route';

const post = (body: Record<string, unknown>) => POST(new NextRequest('https://bosun.test/api/servers', {
  method: 'POST', body: JSON.stringify(body),
}));

const patch = (body: Record<string, unknown>) => PATCH(new NextRequest('https://bosun.test/api/servers/s1', {
  method: 'PATCH', body: JSON.stringify(body),
}), { params: Promise.resolve({ serverId: 's1' }) });

const serverBody = (extra: Record<string, unknown> = {}) => ({
  name: 'one', hostname: 'one.test', ssh_user: 'root', ...extra,
});

describe('server platform validation', () => {
  it('rejects an unknown platform with 400 and lists the installed ids', async () => {
    const res = await post(serverBody({ platform: 'openbsd' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe('Unknown platform "openbsd" (available: freebsd, linux, unraid, windows)');
  });

  it('defaults an empty or missing platform to linux', async () => {
    for (const platform of ['', undefined]) {
      h.inserts = [];
      const res = await post(serverBody(platform === undefined ? {} : { platform }));
      expect(res.status).toBe(201);
      const insert = h.inserts.find(c => c.sql.startsWith('INSERT INTO servers'));
      expect(insert?.params[10]).toBe('linux');
    }
  });

  it('rejects an unknown platform on update with 400', async () => {
    const res = await patch({ platform: 'openbsd' });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain('Unknown platform "openbsd"');
  });
});
