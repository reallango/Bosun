import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  const state = {
    keys: [] as Row[],
    notifications: [] as Row[],
  };

  const rqlite = {
    async query(sql: string) {
      if (sql.startsWith('SELECT id, revoked_at, expires_at FROM api_keys WHERE created_by IS NULL')) {
        const rows = state.keys.filter(k => k.created_by === null);
        return { columns: ['id', 'revoked_at', 'expires_at'], values: rows.map(k => [k.id, k.revoked_at, k.expires_at]) };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
    async execute(sql: string, params: unknown[] = []) {
      if (sql.startsWith('INSERT OR IGNORE INTO notifications')) {
        const dedupe = params[7] as string | null;
        if (dedupe && state.notifications.some(n => n.dedupe_key === dedupe)) {
          return { last_insert_id: '0', rows_affected: 0 };
        }
        state.notifications.push({
          id: params[0], server_id: params[1], severity: params[2], title: params[3], message: params[4],
          kind: params[5], link: params[6], dedupe_key: dedupe, audience: params[8], data: params[9],
        });
        return { last_insert_id: '0', rows_affected: 1 };
      }
      throw new Error(`unexpected execute: ${sql}`);
    },
  };

  return { state, rqlite };
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: h.rqlite,
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) =>
    r.values.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
}));

import { warnAboutApiKeysWithoutCreator } from './api-key-orphans';

const key = (id: string, over: Record<string, unknown> = {}) => ({
  id, created_by: null, revoked_at: null, expires_at: null, ...over,
});

beforeEach(() => {
  h.state.keys = [];
  h.state.notifications = [];
});

describe('the startup notice for API keys whose creator was deleted', () => {
  it('names the count of active keys only, once', async () => {
    h.state.keys = [
      key('integration-billing'),
      key('active-2', { expires_at: '2099-01-01T00:00:00.000Z' }),
      key('expired', { expires_at: '2020-01-01T00:00:00.000Z' }),
      key('revoked', { revoked_at: '2026-01-01T00:00:00.000Z' }),
      key('owned', { created_by: 'u1' }),
    ];

    expect(await warnAboutApiKeysWithoutCreator()).toBe(2);
    expect(h.state.notifications).toHaveLength(1);
    const notice = h.state.notifications[0];
    expect(notice).toMatchObject({
      kind: 'api_key_orphan', severity: 'warning', audience: 'admin',
      link: '/settings/api-access', dedupe_key: 'api-key-orphans:startup',
    });
    expect(String(notice.title)).toBe('2 API keys have no creator');
    expect(String(notice.message)).toContain('they keep their own access levels, with nobody\'s level limiting them');
    expect(String(notice.message)).not.toContain('full access level');
    expect(String(notice.message)).not.toContain('integration-billing');

    // A second node (or this one on its next start) passes the same dedupe key: the bell does not fill up.
    expect(await warnAboutApiKeysWithoutCreator()).toBe(2);
    expect(h.state.notifications).toHaveLength(1);
  });

  it('uses "has" and singular wording for one key', async () => {
    h.state.keys = [key('only')];
    expect(await warnAboutApiKeysWithoutCreator()).toBe(1);
    const notice = h.state.notifications[0];
    expect(String(notice.title)).toBe('1 API key has no creator');
    expect(String(notice.message)).toContain('it keeps its own access level, with nobody\'s level limiting it');
    expect(String(notice.message)).not.toContain('full access level');
  });

  it('stays quiet when every key without a creator is revoked or expired', async () => {
    h.state.keys = [
      key('expired', { expires_at: '2020-01-01T00:00:00.000Z' }),
      key('revoked', { revoked_at: '2026-01-01T00:00:00.000Z' }),
    ];
    expect(await warnAboutApiKeysWithoutCreator()).toBe(0);
    expect(h.state.notifications).toHaveLength(0);
  });
});
