import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'admin', role: 'admin' }),
  requireRole: () => null,
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/secrets/store', () => ({
  SecretError: class SecretError extends Error {},
  resolveSecretRef: async () => { throw new Error('resolveSecretRef must not be called for a plaintext password'); },
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async (sql: string) => (sql.includes('SELECT s.hostname')
      ? { values: [['bsd.test', 22, 'openbsd', 'root', null, null]] }
      : { values: [] }),
    execute: async () => ({}),
  },
}));

import { POST } from './route';

const provision = (body: Record<string, unknown>) => POST(new NextRequest('https://bosun.test/api/servers/provision', {
  method: 'POST', body: JSON.stringify(body),
}));

describe('provision platform validation', () => {
  it('rejects an unknown platform before touching the host with 400', async () => {
    const res = await provision({ hostname: 'bsd.test', admin_username: 'root', admin_password: 'secret', platform: 'openbsd' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({
      message: 'Unknown platform "openbsd" (available: freebsd, linux, unraid, windows)', code: 'VALIDATION_ERROR',
    });
  });

  it('refuses to re-provision a record whose platform package is gone with 409', async () => {
    const res = await provision({ server_id: 's1', admin_username: 'root', admin_password: 'secret' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({
      message: 'Unknown platform "openbsd" (available: freebsd, linux, unraid, windows)', code: 'UNKNOWN_PLATFORM',
    });
  });
});
