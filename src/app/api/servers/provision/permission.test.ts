/**
 * `servers.provision` is the one permission behind the three provisioning entry points and adding a server.
 * A Read only API key in a group that grants it must succeed; without the grant it must be refused before the
 * host or the database is touched; Full access keeps working. `hasPermission` is real here, with the database
 * reads behind it mocked, so these tests cover the wiring, not a stub.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Grant = { permission: string; scope: { type: string; id?: string }; effect?: 'allow' | 'deny' };
type Call = { kind: 'exec' | 'execWithKey' | 'query' | 'execute'; text?: string; sql?: string };

const h = vi.hoisted(() => ({
  principal: { userId: 'u1', username: 'admin', role: 'admin', authType: 'session' } as Record<string, unknown>,
  grants: [] as Grant[],
  calls: [] as Call[],
  keyPublic: 'ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABgQC7 lab1.test-bosun-svc',
}));

const cmdText = (command: unknown) => (typeof command === 'string' ? command : `${(command as { command?: string })?.command ?? ''}`);

vi.mock('@/lib/auth/middleware', async () => {
  const { NextResponse } = await import('next/server');
  return {
    requireAuth: async () => h.principal,
    // The real level check, so the tests can show that other routes still need Full access.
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
  allServerContexts: async () => [{ id: 'srv1', groupIds: [] }],
  loadGroupGrants: async () => h.grants,
}));
vi.mock('@/lib/os/provisioning-mode', () => ({
  getProvisioningMode: async () => 'legacy',
  provisioningModeFor: async () => 'legacy',
}));
vi.mock('@/lib/secrets/store', () => ({
  SecretError: class SecretError extends Error {},
  resolveSecretRef: async () => { throw new Error('resolveSecretRef must not be called for a plaintext password'); },
}));
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'x'.repeat(32) }));
vi.mock('@/lib/crypto/keys', () => ({ encrypt: (value: string) => `enc:${value}` }));
vi.mock('@/lib/ssh/keygen', () => ({
  generateSSHKeyPair: (name: string) => ({ privateKey: 'PRIVATE-NEW', publicKey: `ssh-ed25519 AAAANEWKEYBODY0123456789 ${name}`, fingerprint: 'SHA256:new' }),
}));
vi.mock('@/lib/ssh/admin-exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ssh/admin-exec')>();
  return {
    ...actual,
    pinnedHostKey: async () => undefined,
    sshExec: async (_cfg: unknown, command: unknown) => {
      h.calls.push({ kind: 'exec', text: cmdText(command) });
      return { stdout: 'READY\nOK\nBOSUN_REMOVED=1\nBOSUN_LOOKALIKE=0\nBOSUN_SHELL_OK\n', stderr: '', exitCode: 0 };
    },
    sshExecWithKey: async (_target: unknown, command: unknown) => {
      h.calls.push({ kind: 'execWithKey', text: cmdText(command) });
      return { stdout: 'connected', stderr: '', exitCode: 0 };
    },
  };
});
vi.mock('@/lib/audit/logger', () => ({ logAudit: async (entry: unknown) => { h.calls.push({ kind: 'execute', sql: `AUDIT ${JSON.stringify(entry)}` }); }, AuditActions: { SERVER_CREATE: 'server.create', SERVER_PROVISION_KEYS: 'server.provision.keys' } }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rowsToObjects: (r: { values?: unknown[][] }) => (r.values ?? []).map(v => ({ id: v[0], name: v[1] })),
  rqlite: {
    query: async (sql: string) => {
      h.calls.push({ kind: 'query', sql });
      if (sql.includes('FROM ssh_keys WHERE id = ?')) return { values: [[h.keyPublic]] };
      if (sql.includes("poller.default_interval_sec")) return { values: [['15']] };
      return { values: [] };
    },
    execute: async (sql: string, params: unknown[] = []) => {
      h.calls.push({ kind: 'execute', sql, text: JSON.stringify(params) });
      return {};
    },
  },
}));

import { POST as provisionPOST } from './route';
import { POST as keysPOST } from './keys/route';
import { POST as serversPOST } from '@/app/api/servers/route';
import { PATCH as serversPATCH, DELETE as serversDELETE } from '@/app/api/servers/[serverId]/route';

const provision = (body: Record<string, unknown> = {}) => provisionPOST(new NextRequest('https://bosun.test/api/servers/provision', {
  method: 'POST', body: JSON.stringify(provisionBody(body)),
}));
const cleanKeys = (body: Record<string, unknown> = {}) => keysPOST(new NextRequest('https://bosun.test/api/servers/provision/keys', {
  method: 'POST', body: JSON.stringify({ hostname: 'lab1.test', admin_username: 'administrator', admin_password: 'secret', platform: 'linux', keep_key_id: 'k1', fingerprints: ['SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'], ...body }),
}));
const addServer = (body: Record<string, unknown> = {}) => serversPOST(new NextRequest('https://bosun.test/api/servers', {
  method: 'POST', body: JSON.stringify({ name: 'lab1', hostname: 'lab1.test', ssh_user: 'bosun-svc', platform: 'linux', ...body }),
}));

const provisionBody = (extra: Record<string, unknown> = {}) => ({
  hostname: 'lab1.test', admin_username: 'administrator', admin_password: 'secret', platform: 'windows',
  create_shell_account: false, ...extra,
});

const remoteTouches = () => h.calls.filter(c => c.kind === 'exec' || c.kind === 'execWithKey');
const writes = () => h.calls.filter(c => c.kind === 'execute' && !String(c.sql).startsWith('AUDIT'));

const viewer = (granted: boolean, extraGrants: Grant[] = []) => {
  h.principal = { userId: 'apikey:k1', username: 'lab-controller', role: 'viewer', authType: 'api_key', apiKeyId: 'k1' };
  h.grants = [...(granted ? [{ permission: 'servers.provision', scope: { type: 'all' } } as Grant] : []), ...extraGrants];
};
const admin = () => {
  h.principal = { userId: 'u1', username: 'admin', role: 'admin', authType: 'session' };
  h.grants = [];
};

beforeEach(() => {
  h.calls = [];
  h.grants = [];
  admin();
});

describe('POST /api/servers/provision needs servers.provision', () => {
  it('refuses a Read only API key without the permission, naming it, before any host or database change', async () => {
    viewer(false);
    const res = await provision();

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({
      code: 'FORBIDDEN', permission: 'servers.provision', message: 'Not permitted: requires the "Provision and add servers" permission',
    });
    expect(remoteTouches()).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it('lets a Read only API key whose group grants servers.provision provision a host', async () => {
    viewer(true);
    const res = await provision();

    expect(res.status).toBe(200);
    expect((await res.json()).data.test_success).toBe(true);
    expect(remoteTouches().length).toBeGreaterThan(0);
    expect(h.calls.some(c => c.kind === 'execute' && String(c.sql).startsWith('INSERT INTO ssh_keys'))).toBe(true);
  });

  it('keeps Full access working', async () => {
    const res = await provision();
    expect(res.status).toBe(200);
    expect((await res.json()).data.test_success).toBe(true);
  });

  it('also needs the caller to see an existing server id, even with the permission', async () => {
    viewer(true, [{ permission: 'servers.view', scope: { type: 'server', id: 'srv1' }, effect: 'deny' }]);
    const res = await provision({ server_id: 'srv1' });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({ code: 'FORBIDDEN', permission: 'servers.view' });
    expect(remoteTouches()).toEqual([]);
    expect(writes()).toEqual([]);
  });
});

describe('POST /api/servers/provision/keys needs servers.provision', () => {
  it('refuses a Read only API key without the permission, naming it, before any host or database change', async () => {
    viewer(false);
    const res = await cleanKeys();

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({
      code: 'FORBIDDEN', permission: 'servers.provision', message: 'Not permitted: requires the "Provision and add servers" permission',
    });
    expect(remoteTouches()).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it('lets a Read only API key whose group grants servers.provision inspect the host\'s keys', async () => {
    viewer(true);
    const res = await cleanKeys();

    expect(res.status).toBe(200);
    expect(remoteTouches().length).toBeGreaterThan(0);
  });

  it('keeps Full access working', async () => {
    const res = await cleanKeys();
    expect(res.status).toBe(200);
  });
});

describe('POST /api/servers (add a server) needs servers.provision', () => {
  it('refuses a Read only API key without the permission, naming it, before touching the database', async () => {
    viewer(false);
    const res = await addServer();

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({
      code: 'FORBIDDEN', permission: 'servers.provision', message: 'Not permitted: requires the "Provision and add servers" permission',
    });
    expect(writes()).toEqual([]);
  });

  it('lets a Read only API key whose group grants servers.provision add the server', async () => {
    viewer(true);
    const res = await addServer();

    expect(res.status).toBe(201);
    expect(h.calls.some(c => c.kind === 'execute' && String(c.sql).startsWith('INSERT INTO servers'))).toBe(true);
  });

  it('keeps Full access working', async () => {
    const res = await addServer();
    expect(res.status).toBe(201);
  });

  it('still validates the body for a granted caller', async () => {
    viewer(true);
    const res = await addServer({ ssh_user: '' });

    expect(res.status).toBe(400);
    expect(writes()).toEqual([]);
  });

  it('does not open editing, or deleting a server it did not add, to the permission', async () => {
    viewer(true);
    const patch = await serversPATCH(new NextRequest('https://bosun.test/api/servers/srv1', {
      method: 'PATCH', body: JSON.stringify({ name: 'renamed' }),
    }), { params: Promise.resolve({ serverId: 'srv1' }) });
    // srv1 has no created_by in this fixture, so the narrow path refuses it.
    const del = await serversDELETE(new NextRequest('https://bosun.test/api/servers/srv1', { method: 'DELETE' }), { params: Promise.resolve({ serverId: 'srv1' }) });

    expect(patch.status).toBe(403);
    expect(del.status).toBe(403);
    expect((await patch.json()).error.message).toContain('Full access');
    expect(writes()).toEqual([]);
  });
});
