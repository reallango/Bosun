import { createRequire } from 'module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  interface FakeKey {
    id: string; name: string; key_prefix: string;
    created_by: string | null; revoked_at: string | null; expires_at: string | null;
  }
  interface FakeGroup { api_key_id: string; group_id: string }
  interface AuditEntry { action: string; category?: string; status: string; details?: string; userId?: string }

  const state = {
    keys: [] as FakeKey[],
    groups: [] as FakeGroup[],
    audits: [] as AuditEntry[],
    notifications: [] as Record<string, unknown>[],
    cacheInvalidations: 0,
    failAuditFor: null as string | null,
    failNotification: false,
    queryBarrier: 0,
    queryResolvers: [] as (() => void)[],
  };

  const rqlite = {
    async query(sql: string) {
      if (!sql.startsWith('SELECT id, name, key_prefix, revoked_at, expires_at FROM api_keys WHERE created_by IS NULL')) {
        throw new Error(`unexpected query: ${sql}`);
      }
      const rows = state.keys
        .filter(k => k.created_by === null && k.revoked_at === null)
        .map(k => ({ id: k.id, name: k.name, key_prefix: k.key_prefix, revoked_at: k.revoked_at, expires_at: k.expires_at }));
      if (state.queryBarrier > 0) {
        await new Promise<void>(resolve => {
          state.queryResolvers.push(resolve);
          if (state.queryResolvers.length >= state.queryBarrier) {
            state.queryResolvers.splice(0).forEach(done => done());
          }
        });
      }
      return {
        columns: ['id', 'name', 'key_prefix', 'revoked_at', 'expires_at'],
        values: rows.map(k => [k.id, k.name, k.key_prefix, k.revoked_at, k.expires_at]),
      };
    },
    async execute(sql: string, params: unknown[] = []) {
      if (sql.startsWith('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND created_by IS NULL AND revoked_at IS NULL')) {
        const key = state.keys.find(k => k.id === params[1]);
        if (!key || key.created_by !== null || key.revoked_at) return { last_insert_id: '0', rows_affected: 0 };
        key.revoked_at = String(params[0]);
        return { last_insert_id: '0', rows_affected: 1 };
      }
      throw new Error(`unexpected execute: ${sql}`);
    },
  };

  const notify = vi.fn(async (notice: Record<string, unknown>) => {
    if (state.failNotification) throw new Error('notification store down');
    state.notifications.push(notice);
    return true;
  });
  const logAudit = vi.fn(async (entry: AuditEntry) => {
    if (state.failAuditFor && String(entry.details).startsWith(`${state.failAuditFor} (`)) throw new Error('audit store down');
    state.audits.push(entry);
  });
  const invalidateApiKeyCache = vi.fn(() => { state.cacheInvalidations += 1; });

  return { state, rqlite, notify, logAudit, invalidateApiKeyCache };
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: h.rqlite,
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) =>
    r.values.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
}));
vi.mock('@/lib/notifications/store', () => ({ notify: h.notify }));
vi.mock('@/lib/audit/logger', async () => {
  const actual = await vi.importActual<typeof import('@/lib/audit/logger')>('@/lib/audit/logger');
  return { ...actual, logAudit: h.logAudit };
});
vi.mock('./api-key-auth', () => ({ invalidateApiKeyCache: h.invalidateApiKeyCache }));

import {
  ORPHAN_API_KEYS_SQL, REVOKE_ORPHAN_API_KEY_SQL, revokeApiKeysWithoutCreator,
} from './api-key-orphans';

const key = (id: string, over: Partial<{
  created_by: string | null; revoked_at: string | null; expires_at: string | null;
}> = {}) => ({
  id, name: id, key_prefix: `bosun_${id}`, created_by: null, revoked_at: null, expires_at: null, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.state.keys = [];
  h.state.groups = [];
  h.state.audits = [];
  h.state.notifications = [];
  h.state.cacheInvalidations = 0;
  h.state.failAuditFor = null;
  h.state.failNotification = false;
  h.state.queryBarrier = 0;
  h.state.queryResolvers = [];
});

describe('revoking API keys whose creator was deleted', () => {
  it('revokes only active keys without a creator and keeps their rows and group memberships', async () => {
    h.state.keys = [
      key('active'),
      key('future', { expires_at: '2099-01-01T00:00:00.000Z' }),
      key('expired', { expires_at: '2020-01-01T00:00:00.000Z' }),
      key('already-revoked', { revoked_at: '2026-01-01T00:00:00.000Z' }),
      key('owned', { created_by: 'u1' }),
      key('dangling', { created_by: 'deleted-user' }),
    ];
    h.state.groups = [
      { api_key_id: 'active', group_id: 'g-lab' },
      { api_key_id: 'owned', group_id: 'g-owned' },
    ];

    expect(await revokeApiKeysWithoutCreator()).toBe(2);

    expect(h.state.keys.find(k => k.id === 'active')?.revoked_at).toBeTruthy();
    expect(h.state.keys.find(k => k.id === 'future')?.revoked_at).toBeTruthy();
    expect(h.state.keys.find(k => k.id === 'expired')?.revoked_at).toBeNull();
    expect(h.state.keys.find(k => k.id === 'already-revoked')?.revoked_at).toBe('2026-01-01T00:00:00.000Z');
    expect(h.state.keys.find(k => k.id === 'owned')?.revoked_at).toBeNull();
    expect(h.state.keys.find(k => k.id === 'dangling')?.revoked_at).toBeNull();
    expect(h.state.groups).toEqual([
      { api_key_id: 'active', group_id: 'g-lab' },
      { api_key_id: 'owned', group_id: 'g-owned' },
    ]);

    expect(h.state.audits).toHaveLength(2);
    for (const entry of h.state.audits) {
      expect(entry).toMatchObject({ action: 'api_key.revoke', category: 'api_key', status: 'success' });
      expect(entry.userId).toBeUndefined();
      expect(entry.details).toMatch(/^.+ \(prefix bosun_.+\); creator deleted$/);
    }
    expect(h.state.audits.map(e => e.details)).toEqual([
      'active (prefix bosun_active); creator deleted',
      'future (prefix bosun_future); creator deleted',
    ]);

    expect(h.notify).toHaveBeenCalledTimes(1);
    const notice = h.state.notifications[0];
    expect(notice).toMatchObject({
      kind: 'api_key_orphan', severity: 'warning', audience: 'admin', link: '/settings/api-access',
      title: '2 API keys revoked',
    });
    expect(String(notice.message)).toContain('2 API keys were revoked');
    expect(String(notice.message)).toContain('the account that created them was deleted');
    expect(String(notice.message)).toContain('stops working');
    expect(String(notice.message)).not.toContain('active');
    expect(notice.dedupeKey).toBeUndefined();
    expect(h.state.cacheInvalidations).toBe(1);
  });

  it('does nothing on a second sweep', async () => {
    h.state.keys = [key('one')];
    expect(await revokeApiKeysWithoutCreator()).toBe(1);
    expect(await revokeApiKeysWithoutCreator()).toBe(0);
    expect(h.state.audits).toHaveLength(1);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.state.cacheInvalidations).toBe(1);
  });

  it('reports each key once when two sweeps run together', async () => {
    h.state.keys = [key('one'), key('two')];
    h.state.queryBarrier = 2;

    const [a, b] = await Promise.all([revokeApiKeysWithoutCreator(), revokeApiKeysWithoutCreator()]);

    expect(a + b).toBe(2);
    expect(h.state.keys.every(k => Boolean(k.revoked_at))).toBe(true);
    expect(h.state.audits).toHaveLength(2);
    expect(h.notify).toHaveBeenCalledTimes([a, b].filter(n => n > 0).length);
    expect(h.state.cacheInvalidations).toBe([a, b].filter(n => n > 0).length);
  });

  it('keeps revoking when an audit write fails', async () => {
    h.state.keys = [key('a'), key('b'), key('c')];
    h.state.failAuditFor = 'b';

    expect(await revokeApiKeysWithoutCreator()).toBe(3);
    expect(h.state.keys.every(k => Boolean(k.revoked_at))).toBe(true);
    expect(h.state.audits.map(e => e.details)).toEqual([
      'a (prefix bosun_a); creator deleted',
      'c (prefix bosun_c); creator deleted',
    ]);
    expect(h.state.notifications[0]).toMatchObject({ title: '3 API keys revoked' });
  });

  it('keeps revoking when the notification fails', async () => {
    h.state.keys = [key('a'), key('b')];
    h.state.failNotification = true;

    expect(await revokeApiKeysWithoutCreator()).toBe(2);
    expect(h.state.keys.every(k => Boolean(k.revoked_at))).toBe(true);
    expect(h.state.audits).toHaveLength(2);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.state.cacheInvalidations).toBe(1);
  });

  it('uses singular wording for one revoked key', async () => {
    h.state.keys = [key('only')];
    expect(await revokeApiKeysWithoutCreator()).toBe(1);
    const notice = h.state.notifications[0];
    expect(notice).toMatchObject({ title: '1 API key revoked' });
    expect(String(notice.message)).toContain('1 API key was revoked');
    expect(String(notice.message)).toContain('the account that created it was deleted');
  });

  it('does not notify or invalidate the cache when nothing was revoked', async () => {
    h.state.keys = [key('expired', { expires_at: '2020-01-01T00:00:00.000Z' })];
    expect(await revokeApiKeysWithoutCreator()).toBe(0);
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.state.cacheInvalidations).toBe(0);
  });
});

interface SqliteStatement {
  run(...params: unknown[]): { changes: number };
  all(): { id: string }[];
  get(...params: unknown[]): Record<string, unknown>;
}
interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const require = createRequire(import.meta.url);
const sqlite = (() => {
  try { return require('node:sqlite') as { DatabaseSync: new (path: string) => SqliteDb }; } catch { return null; }
})();
const describeIfSqlite = sqlite?.DatabaseSync ? describe : describe.skip;

describeIfSqlite('the orphan key SQL against real SQLite', () => {
  it('selects and revokes only active keys with no creator', () => {
    const db = new sqlite!.DatabaseSync(':memory:');
    db.exec(`CREATE TABLE api_keys (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, key_prefix TEXT NOT NULL,
      created_by TEXT, revoked_at TEXT, expires_at TEXT
    )`);
    const insert = db.prepare(
      'INSERT INTO api_keys (id, name, key_prefix, created_by, revoked_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insert.run('active', 'active', 'bosun_active', null, null, null);
    insert.run('expired', 'expired', 'bosun_expired', null, null, '2020-01-01T00:00:00.000Z');
    insert.run('already', 'already', 'bosun_already', null, '2026-01-01T00:00:00.000Z', null);
    insert.run('owned', 'owned', 'bosun_owned', 'u1', null, null);
    insert.run('dangling', 'dangling', 'bosun_dangling', 'deleted-user', null, null);

    const select = db.prepare(ORPHAN_API_KEYS_SQL);
    const update = db.prepare(REVOKE_ORPHAN_API_KEY_SQL);

    expect(select.all().map(row => row.id)).toEqual(['active', 'expired']);
    expect(update.run('2026-12-23T00:00:00.000Z', 'active').changes).toBe(1);
    expect(update.run('2026-12-23T00:00:00.000Z', 'active').changes).toBe(0);
    expect(select.all().map(row => row.id)).toEqual(['expired']);

    const row = (id: string) => db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
    expect(row('active').revoked_at).toBe('2026-12-23T00:00:00.000Z');
    expect(row('expired').revoked_at).toBeNull();
    expect(row('already').revoked_at).toBe('2026-01-01T00:00:00.000Z');
    expect(row('owned').revoked_at).toBeNull();
    expect(row('dangling').revoked_at).toBeNull();
    db.close();
  });
});
