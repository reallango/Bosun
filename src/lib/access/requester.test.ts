import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  const state = { keys: [] as Row[], users: [] as Row[] };
  const rqlite = {
    async query(sql: string, params: unknown[] = []) {
      const ok = (columns: string[], values: unknown[][]) => ({ columns, values });
      if (sql.startsWith('SELECT id, name, role, revoked_at, expires_at, created_by FROM api_keys WHERE id = ?')) {
        const k = state.keys.find(x => x.id === params[0]);
        return ok(['id', 'name', 'role', 'revoked_at', 'expires_at', 'created_by'],
          k ? [[k.id, k.name, k.role, k.revoked_at, k.expires_at, k.created_by]] : []);
      }
      if (sql === 'SELECT id, role, disabled FROM users') {
        const r = ok(['id', 'role', 'disabled'], state.users.map(u => [u.id, u.role, u.disabled]));
        return { ...r, types: r.columns.map(() => 'text') };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { state, rqlite };
});

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: h.rqlite,
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) =>
    r.values.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
}));

import { invalidateUserStatus } from '@/lib/auth/user-status';
import { requesterPayload } from './requester';

const key = (over: Record<string, unknown> = {}) => ({
  id: 'k1', name: 'ci', role: 'admin', revoked_at: null, expires_at: null, created_by: 'owner',
  ...over,
});

beforeEach(() => {
  h.state.keys = [];
  h.state.users = [];
  invalidateUserStatus();
});

describe('rebuilding the principal behind a stored request or schedule', () => {
  it('refuses a key revoked by the deletion of its creator', async () => {
    h.state.keys = [key({ revoked_at: '2026-12-23T00:00:00.000Z' })];
    expect(await requesterPayload('api_key', 'k1')).toBeNull();
  });

  it('refuses a live key whose creator no longer exists', async () => {
    h.state.keys = [key()];
    expect(await requesterPayload('api_key', 'k1')).toBeNull();
  });

  it('still accepts a legacy key that records no creator', async () => {
    h.state.keys = [key({ created_by: null })];
    expect(await requesterPayload('api_key', 'k1')).toMatchObject({
      userId: 'apikey:k1', username: 'ci', role: 'admin', authType: 'api_key', apiKeyId: 'k1',
    });
  });
});
