import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => {
  interface FakeUser { id: string; username: string; role: string; disabled: number; password_hash: string }
  interface FakeApiKey {
    id: string; name: string; key_prefix: string; key_hash: string; role: string;
    created_by: string | null; expires_at: string | null; revoked_at: string | null;
  }
  interface FakeKeyGroup { api_key_id: string; group_id: string }

  class FakeDb {
    users: FakeUser[] = [];
    apiKeys: FakeApiKey[] = [];
    keyGroups: FakeKeyGroup[] = [];
    statements: { sql: string; params: unknown[] }[] = [];
    audits: { action: string; details?: string }[] = [];

    reset(): void {
      this.users = [];
      this.apiKeys = [];
      this.keyGroups = [];
      this.statements = [];
      this.audits = [];
    }

    async query(sql: string, params: unknown[] = []) {
      this.statements.push({ sql, params });
      const ok = (columns: string[], values: unknown[][]) => ({ columns, types: columns.map(() => 'text'), values });

      if (/SELECT id, username, role, disabled, password_hash FROM users/.test(sql)) {
        return ok(['id', 'username', 'role', 'disabled', 'password_hash'],
          this.users.map(u => [u.id, u.username, u.role, u.disabled, u.password_hash]));
      }
      if (/SELECT id, role, disabled FROM users/.test(sql)) {
        return ok(['id', 'role', 'disabled'], this.users.map(u => [u.id, u.role, u.disabled]));
      }
      if (/FROM api_keys WHERE key_prefix = \?/.test(sql)) {
        const row = this.apiKeys.find(k => k.key_prefix === String(params[0]));
        return ok(['id', 'name', 'key_hash', 'role', 'expires_at', 'revoked_at', 'created_by'],
          row ? [[row.id, row.name, row.key_hash, row.role, row.expires_at, row.revoked_at, row.created_by]] : []);
      }
      if (/SELECT id, name, role, revoked_at, expires_at, created_by FROM api_keys WHERE id = \?/.test(sql)) {
        const row = this.apiKeys.find(k => k.id === String(params[0]));
        return ok(['id', 'name', 'role', 'revoked_at', 'expires_at', 'created_by'],
          row ? [[row.id, row.name, row.role, row.revoked_at, row.expires_at, row.created_by]] : []);
      }
      return ok([], []);
    }

    async execute(sql: string, params: unknown[] = []) {
      this.statements.push({ sql, params });
      if (/UPDATE api_keys SET revoked_at = \? WHERE created_by = \? AND revoked_at IS NULL/.test(sql)) {
        let n = 0;
        for (const k of this.apiKeys) {
          if (k.created_by === String(params[1]) && !k.revoked_at) { k.revoked_at = String(params[0]); n++; }
        }
        return { last_insert_id: '0', rows_affected: n };
      }
      if (/UPDATE api_keys SET created_by = NULL WHERE created_by = \?/.test(sql)) {
        let n = 0;
        for (const k of this.apiKeys) {
          if (k.created_by === String(params[0])) { k.created_by = null; n++; }
        }
        return { last_insert_id: '0', rows_affected: n };
      }
      if (/DELETE FROM api_key_groups WHERE api_key_id IN \(SELECT id FROM api_keys WHERE created_by = \?\)/.test(sql)) {
        const ids = new Set(this.apiKeys.filter(k => k.created_by === String(params[0])).map(k => k.id));
        const before = this.keyGroups.length;
        this.keyGroups = this.keyGroups.filter(g => !ids.has(g.api_key_id));
        return { last_insert_id: '0', rows_affected: before - this.keyGroups.length };
      }
      if (/DELETE FROM users WHERE id = \?/.test(sql)) {
        const before = this.users.length;
        this.users = this.users.filter(u => u.id !== String(params[0]));
        return { last_insert_id: '0', rows_affected: before - this.users.length };
      }
      return { last_insert_id: '0', rows_affected: 0 };
    }

    async executeBatch(stmts: { sql: string; params?: unknown[] }[]) {
      const results = [];
      for (const s of stmts) results.push(await this.execute(s.sql, s.params || []));
      return results;
    }
  }

  return { db: new FakeDb() };
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: state.db,
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) =>
    r.values.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
}));
vi.mock('@/lib/auth/middleware', () => ({
  requireUserOrFullKey: async () => ({ userId: 'actor', username: 'actor', role: 'admin' }),
  clientIp: () => '10.3.0.1',
}));
vi.mock('@/lib/auth/oidc/settings', () => ({
  oidcOnlyEnabled: async () => false,
  hasUsablePassword: (hash: string) => /^scrypt:[0-9a-f]+:[0-9a-f]+$/i.test(hash),
}));
vi.mock('@/lib/audit/logger', async () => {
  const actual = await vi.importActual<typeof import('@/lib/audit/logger')>('@/lib/audit/logger');
  return { ...actual, logAudit: async (entry: { action: string; details?: string }) => { state.db.audits.push(entry); } };
});

import { DELETE } from './route';
import { authenticateApiKey, invalidateApiKeyCache } from '@/lib/auth/api-key-auth';
import { generateApiKey } from '@/lib/auth/api-keys';
import { invalidateUserStatus } from '@/lib/auth/user-status';
import { requesterPayload } from '@/lib/access/requester';

const db = () => state.db;
const params = (userId: string) => ({ params: Promise.resolve({ userId }) });
const request = () => new NextRequest('http://bosun.test/api/users/owner', { method: 'DELETE' });

function user(id: string, role: string, disabled = 0) {
  db().users.push({ id, username: id, role, disabled, password_hash: 'scrypt:aa:bb' });
}

function key(createdBy: string | null, role: string, id = `key-${db().apiKeys.length + 1}`) {
  const generated = generateApiKey();
  db().apiKeys.push({
    id, name: id, key_prefix: generated.prefix, key_hash: generated.hash, role,
    created_by: createdBy, expires_at: null, revoked_at: null,
  });
  return { id, full: generated.key };
}

async function auth(fullKey: string) {
  return authenticateApiKey(fullKey, null);
}

beforeEach(() => {
  db().reset();
  invalidateApiKeyCache();
  invalidateUserStatus();
});

describe('deleting a user', () => {
  it('refuses an active key with no creator at sign-in', async () => {
    const legacy = key(null, 'admin');

    const result = await auth(legacy.full);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('API_KEY_OWNER_INACTIVE');
    expect(db().apiKeys.find(k => k.id === legacy.id)?.revoked_at).toBeNull();
  });

  it('revokes the keys they created, including after the creator was disabled', async () => {
    user('actor', 'admin');
    user('owner', 'admin');
    const key1 = key('owner', 'admin');

    // Prime the key cache with a working key.
    expect((await auth(key1.full)).ok).toBe(true);

    db().users.find(u => u.id === 'owner')!.disabled = 1;
    invalidateUserStatus();
    const disabled = await auth(key1.full);
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) expect(disabled.code).toBe('API_KEY_OWNER_INACTIVE');

    expect((await DELETE(request(), params('owner'))).status).toBe(200);

    // Simulate the 30 s key-row cache expiring on its own too.
    invalidateApiKeyCache();
    const after = await auth(key1.full);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.status).toBe(401);
    expect(db().apiKeys.find(k => k.id === key1.id)?.revoked_at).toBeTruthy();
    expect(db().statements.some(s => /UPDATE api_keys SET created_by = NULL/.test(s.sql))).toBe(false);
  });

  it('revokes a key created by a lower-role user instead of letting it regain its own level', async () => {
    user('actor', 'admin');
    user('ops', 'operator');
    const key1 = key('ops', 'admin');

    const before = await auth(key1.full);
    expect(before.ok).toBe(true);
    if (before.ok) expect(before.payload.role).toBe('operator');

    db().users.find(u => u.id === 'ops')!.disabled = 1;
    invalidateUserStatus();
    expect((await auth(key1.full)).ok).toBe(false);

    expect((await DELETE(request(), params('ops'))).status).toBe(200);

    // Simulate the 30 s key-row cache expiring on its own too.
    invalidateApiKeyCache();
    const after = await auth(key1.full);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.status).toBe(401);
  });

  it('drops the keys\' group memberships and does not touch keys without a creator', async () => {
    user('actor', 'admin');
    user('owner', 'operator');
    const key1 = key('owner', 'operator');
    const legacy = key(null, 'viewer');
    db().keyGroups.push({ api_key_id: key1.id, group_id: 'g-lab' });
    db().keyGroups.push({ api_key_id: legacy.id, group_id: 'g-legacy' });

    expect((await auth(key1.full)).ok).toBe(true);
    expect((await DELETE(request(), params('owner'))).status).toBe(200);

    expect(db().keyGroups).toEqual([{ api_key_id: legacy.id, group_id: 'g-legacy' }]);
    expect(db().apiKeys.find(k => k.id === legacy.id)?.revoked_at).toBeNull();

    // The sweep owns keys without a creator; sign-in already refuses them.
    const legacyAuth = await auth(legacy.full);
    expect(legacyAuth.ok).toBe(false);
    if (!legacyAuth.ok) expect(legacyAuth.code).toBe('API_KEY_OWNER_INACTIVE');
  });

  it('leaves no principal behind for an access request or schedule made by the deleted user\'s key', async () => {
    user('actor', 'admin');
    user('owner', 'operator');
    const key1 = key('owner', 'admin');
    expect((await auth(key1.full)).ok).toBe(true);

    expect((await DELETE(request(), params('owner'))).status).toBe(200);
    invalidateUserStatus();
    await expect(requesterPayload('api_key', key1.id)).resolves.toBeNull();
  });

  it('reports how many keys it revoked in the response and the audit entry', async () => {
    user('actor', 'admin');
    user('owner', 'operator');
    key('owner', 'operator', 'one');
    key('owner', 'viewer', 'two');
    key('actor', 'admin', 'somebody-else');
    key(null, 'viewer', 'legacy');

    const res = await DELETE(request(), params('owner'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { success: true, apiKeysRevoked: 2 } });
    expect(db().audits.find(a => a.action === 'user.delete')?.details).toContain('API keys revoked: 2');
  });

  it('refreshes the key cache so a recreated account cannot revive the key', async () => {
    user('actor', 'admin');
    user('owner', 'operator');
    const key1 = key('owner', 'operator');

    expect((await auth(key1.full)).ok).toBe(true);
    expect((await DELETE(request(), params('owner'))).status).toBe(200);

    // A new account that reuses the id (or an admin restoring a backup) must not
    // make the cached, pre-delete key row (with no revoked_at) valid again.
    user('owner', 'operator');
    invalidateUserStatus();
    const after = await authenticateApiKey(key1.full, null);
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.status).toBe(401);
  });
});
