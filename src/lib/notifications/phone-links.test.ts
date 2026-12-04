import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Row {
  token_hash: string;
  request_id: string;
  action: 'approve' | 'deny';
  decide_as_user_id: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  revoked: number;
  attempts: number;
  sent_at: string | null;
}

const h = vi.hoisted(() => {
  const db = { rows: [] as Row[] };
  const query = vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes('SELECT attempts FROM phone_links')) {
      const row = db.rows.find(r => r.token_hash === params[0]);
      return { values: [[row ? row.attempts : 0]] };
    }
    if (sql.includes('FROM phone_links WHERE token_hash = ?')) {
      return { rows: db.rows.filter(r => r.token_hash === params[0]) };
    }
    return { rows: [], values: [] };
  });
  const execute = vi.fn(async (sql: string, params: any[] = []) => {
    let affected = 0;
    if (sql.includes('SET used_at = ? WHERE request_id = ?')) {
      for (const r of db.rows) if (r.request_id === params[1] && r.used_at === null) { r.used_at = String(params[0]); affected++; }
    } else if (sql.includes('SET revoked = 1 WHERE request_id = ?')) {
      for (const r of db.rows) if (r.request_id === params[0] && r.revoked === 0) { r.revoked = 1; affected++; }
    } else if (sql.includes('SET revoked = 1 WHERE revoked = 0 AND used_at IS NULL')) {
      for (const r of db.rows) if (r.revoked === 0 && r.used_at === null) { r.revoked = 1; affected++; }
    } else if (sql.includes('SET revoked = 1 WHERE token_hash = ?')) {
      for (const r of db.rows) if (r.token_hash === params[0]) { r.revoked = 1; affected++; }
    } else if (sql.includes('SET attempts = attempts + 1')) {
      for (const r of db.rows) if (r.token_hash === params[0]) { r.attempts++; affected++; }
    }
    return { rows_affected: affected };
  });
  return { db, query, execute };
});
const { db, query, execute } = h;

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: h.query, execute: h.execute },
  rowsToObjects: (r: { rows?: unknown[]; values?: unknown[][] }) => r.rows ?? [],
}));

import * as links from './phone-links';

function row(over: Partial<Row> = {}): Row {
  return {
    token_hash: 'a'.repeat(64),
    request_id: 'req-1',
    action: 'approve',
    decide_as_user_id: 'u-admin',
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    used_at: null,
    revoked: 0,
    attempts: 0,
    sent_at: new Date().toISOString(),
    ...over,
  };
}

beforeEach(() => {
  db.rows = [];
  vi.clearAllMocks();
});

describe('phone links', () => {
  it('stores and reads only a SHA-256 hash', async () => {
    const raw = 'raw-token-value';
    const hash = links.hashPhoneToken(raw);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(raw);
    db.rows = [row({ token_hash: hash })];
    const got = await links.getPhoneLink(hash);
    expect(got).toMatchObject({ request_id: 'req-1', action: 'approve', revoked: 0, attempts: 0 });
    expect(got).not.toHaveProperty('token');
  });

  it('marks both links of a request used together (single use)', async () => {
    db.rows = [row({ action: 'approve' }), row({ token_hash: 'b'.repeat(64), action: 'deny' })];
    await links.markPhoneLinksUsed('req-1');
    expect(db.rows.every(r => r.used_at !== null)).toBe(true);
  });

  it('revokes both links when the request is decided anywhere else', async () => {
    db.rows = [row({ action: 'approve' }), row({ token_hash: 'b'.repeat(64), action: 'deny' })];
    await links.revokePhoneLinksForRequest('req-1');
    expect(db.rows.every(r => r.revoked === 1)).toBe(true);
  });

  it('revoke-all leaves already-used links alone and counts the rest', async () => {
    db.rows = [
      row({ token_hash: 'a'.repeat(64) }),
      row({ token_hash: 'b'.repeat(64), request_id: 'req-2' }),
      row({ token_hash: 'c'.repeat(64), request_id: 'req-3', used_at: new Date().toISOString() }),
    ];
    const revoked = await links.revokeAllPhoneLinks();
    expect(revoked).toBe(2);
    expect(db.rows.map(r => r.revoked)).toEqual([1, 1, 0]);
  });

  it('counts failed code attempts per token', async () => {
    db.rows = [row({ attempts: 2 })];
    await expect(links.recordPhoneLinkAttempt('a'.repeat(64))).resolves.toBe(3);
    await expect(links.recordPhoneLinkAttempt('a'.repeat(64))).resolves.toBe(4);
  });
});
