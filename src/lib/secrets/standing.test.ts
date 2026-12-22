import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenPayload } from '@/lib/auth/jwt';
import { rqlite } from '@/lib/db/rqlite-client';
import { hasPermission } from '@/lib/permissions/authorize';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { resolveSecretRef } from './store';
import {
  checkStandingPattern, createStandingGrant, deleteStandingGrant, listMyStandingGrants, listStandingGrants,
  patternMatches, standingGrantForUse, STANDING_GRANT_MAX_DAYS,
} from './standing';

vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'test-master-key-for-standing-grants' }));
vi.mock('@/lib/crypto/keys', () => ({
  encrypt: (value: string) => `enc:${value}`,
  decrypt: (value: string) => value.replace(/^enc:/, ''),
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: vi.fn(), execute: vi.fn() },
  rowsToObjects: (result: { rows?: unknown[] }) => result.rows ?? [],
}));
vi.mock('@/lib/permissions/authorize', () => ({ hasPermission: vi.fn() }));
vi.mock('@/lib/audit/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/audit/logger')>();
  return { ...actual, logAudit: vi.fn() };
});
vi.mock('@/lib/notifications/store', () => ({ notify: vi.fn(async () => true) }));

const query = vi.mocked(rqlite.query);
const execute = vi.mocked(rqlite.execute);
const permission = vi.mocked(hasPermission);
const audit = vi.mocked(logAudit);

interface SecretRow {
  id: string; name: string; value_enc: string; description: string | null; server_id: string | null;
  created_by: string; allowed_sinks: string; use_by: string; use_group_id: string | null;
  max_uses: number | null; use_count: number; notify_on_use: number; expires_at: string | null;
  created_at: string; updated_at: string; last_used_at: string | null;
}
interface GrantRow {
  id: string; group_id: string; sink: string; name_pattern: string; server_id: string | null;
  expires_at: string; created_by: string; created_at: string;
}

const db = {
  secrets: [] as SecretRow[],
  grants: [] as GrantRow[],
  groups: [] as Array<{ id: string; name: string }>,
  userGroups: [] as Array<{ user_id: string; group_id: string }>,
  keyGroups: [] as Array<{ api_key_id: string; group_id: string }>,
  servers: new Set(['srv-1', 'srv-2']),
  failGrants: false,
};

const admin: TokenPayload = { userId: 'user-1', username: 'alice', role: 'admin', authType: 'session' };
const member: TokenPayload = { userId: 'user-2', username: 'bob', role: 'operator', authType: 'session' };
const outsider: TokenPayload = { userId: 'user-3', username: 'carol', role: 'operator', authType: 'session' };
const apiKey: TokenPayload = { userId: 'apikey:key-1', username: 'agent', role: 'operator', authType: 'api_key', apiKeyId: 'key-1' };

const createdBy = (p: TokenPayload) => JSON.stringify({ type: p.authType === 'api_key' ? 'api_key' : 'user', id: p.userId, name: p.username });

function addSecret(name: string, extra: Partial<SecretRow> = {}): SecretRow {
  const row: SecretRow = {
    id: `s-${name}`, name, value_enc: `enc:${name}-value`, description: null, server_id: 'srv-1',
    created_by: createdBy(admin), allowed_sinks: JSON.stringify(['display.type']), use_by: 'creator', use_group_id: 'g-lab',
    max_uses: null, use_count: 0, notify_on_use: 0, expires_at: null,
    created_at: '2026-12-22 00:00:00', updated_at: '2026-12-22 00:00:00', last_used_at: null, ...extra,
  };
  db.secrets.push(row);
  return row;
}

function addGrant(extra: Partial<GrantRow> = {}): GrantRow {
  const row: GrantRow = {
    id: `sg-${db.grants.length + 1}`, group_id: 'g-lab', sink: 'terminal.send', name_pattern: 'lab/*', server_id: null,
    expires_at: '2030-01-01 00:00:00', created_by: 'user-1', created_at: '2026-12-22 00:00:00', ...extra,
  };
  db.grants.push(row);
  return row;
}

/** Grants for the principals in `db.userGroups` / `db.keyGroups`, the way the real join reads them. */
function grantRowsFor(table: 'user_groups' | 'api_key_groups', id: string, sink?: string): GrantRow[] {
  const ids = new Set(
    (table === 'user_groups' ? db.userGroups.filter(m => m.user_id === id).map(m => m.group_id)
      : db.keyGroups.filter(m => m.api_key_id === id).map(m => m.group_id)),
  );
  return db.grants.filter(g => ids.has(g.group_id) && (sink === undefined || g.sink === sink));
}

beforeEach(() => {
  db.secrets.length = 0;
  db.grants.length = 0;
  db.userGroups.length = 0;
  db.keyGroups.length = 0;
  db.failGrants = false;
  db.groups = [{ id: 'g-lab', name: 'test-lab' }, { id: 'g-ops', name: 'ops' }];
  vi.clearAllMocks();
  permission.mockImplementation(async (p, perm) => p.role === 'admin' || perm === 'secrets.use');
  query.mockImplementation(async (sql: string, params?: unknown[]): Promise<any> => {
    const p = params ?? [];
    if (sql.includes('FROM secret_standing_grants')) {
      if (db.failGrants) throw new Error('database is down');
      if (sql.includes('WHERE id = ?')) return { rows: db.grants.filter(g => g.id === p[0]) };
      if (sql.includes('LEFT JOIN permission_groups') && !sql.includes(' m ON ')) {
        return {
          rows: db.grants.map(g => ({ ...g, group_name: db.groups.find(x => x.id === g.group_id)?.name ?? null })),
        };
      }
      const table = sql.includes('JOIN user_groups m') ? 'user_groups' : 'api_key_groups';
      const bySink = sql.includes('WHERE sg.sink = ?');
      const rows = grantRowsFor(table, String(p[bySink ? 1 : 0]), bySink ? String(p[0]) : undefined)
        .map(g => ({ ...g, group_name: db.groups.find(x => x.id === g.group_id)?.name ?? null }));
      return { rows };
    }
    if (sql.includes('SELECT id, name FROM permission_groups WHERE id = ?')) {
      return { rows: db.groups.filter(g => g.id === p[0]) };
    }
    if (sql.includes('SELECT id, name FROM permission_groups WHERE name = ?')) {
      return { rows: db.groups.filter(g => g.name === p[0]) };
    }
    if (sql.includes('SELECT name FROM permission_groups WHERE id = ?')) {
      const g = db.groups.find(x => x.id === p[0]);
      return { values: g ? [[g.name]] : [] };
    }
    if (sql.includes('FROM user_groups')) {
      const hit = db.userGroups.some(m => m.user_id === p[0] && m.group_id === p[1]);
      return { values: hit ? [[1]] : [] };
    }
    if (sql.includes('FROM api_key_groups')) {
      const hit = db.keyGroups.some(m => m.api_key_id === p[0] && m.group_id === p[1]);
      return { values: hit ? [[1]] : [] };
    }
    if (sql.includes('FROM secrets WHERE name = ?')) return { rows: db.secrets.filter(r => r.name === p[0]) };
    if (sql.includes('FROM servers WHERE id = ?')) return { values: db.servers.has(String(p[0])) ? [[p[0]]] : [] };
    if (sql.includes('FROM secret_uses')) {
      const success = sql.includes("outcome = 'success'");
      const count = 0 + (success ? 0 : 0);
      return { values: [[count]] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
  execute.mockImplementation(async (sql: string, params?: unknown[]): Promise<any> => {
    const p = params ?? [];
    if (sql.includes('INSERT INTO secret_standing_grants')) {
      db.grants.push({
        id: String(p[0]), group_id: String(p[1]), sink: String(p[2]), name_pattern: String(p[3]),
        server_id: p[4] as string | null, expires_at: String(p[5]), created_by: String(p[6]), created_at: '2026-12-22 00:00:00',
      });
      return { rows_affected: 1 };
    }
    if (sql.includes('DELETE FROM secret_standing_grants')) {
      const i = db.grants.findIndex(g => g.id === p[0]);
      if (i >= 0) db.grants.splice(i, 1);
      return { rows_affected: i >= 0 ? 1 : 0 };
    }
    if (sql.includes('UPDATE secrets SET use_count')) {
      const row = db.secrets.find(r => r.id === p[0]);
      if (!row) return { rows_affected: 0 };
      if (row.max_uses !== null && row.use_count >= row.max_uses) return { rows_affected: 0 };
      row.use_count += 1;
      return { rows_affected: 1 };
    }
    if (sql.includes('INSERT INTO secret_uses')) return { rows_affected: 1 };
    throw new Error(`Unexpected execute: ${sql}`);
  });
});

const term = { sink: 'terminal.send', serverId: 'srv-1', target: 'sess-1' };

function auditCalls(action: string) {
  return audit.mock.calls.map(([entry]) => entry).filter(e => e.action === action);
}

describe('standing grant patterns', () => {
  it('accepts a glob that names part of a secret name', () => {
    expect(checkStandingPattern('lab/*')).toBe('lab/*');
    expect(checkStandingPattern('lab/db-*')).toBe('lab/db-*');
    expect(checkStandingPattern('vm/*/root')).toBe('vm/*/root');
  });

  it('refuses a bare * (and any all-* pattern), so a grant never covers every secret', () => {
    for (const pattern of ['*', '**', ' * ']) {
      expect(() => checkStandingPattern(pattern)).toThrow(/only "\*"/);
    }
  });

  it('refuses characters a secret name cannot have, empty segments and a too-long pattern', () => {
    for (const pattern of ['Lab/*', 'lab/*?', 'lab/* x', 'lab//x', 'lab/../x', '/lab/x', `${'a'.repeat(121)}`]) {
      expect(() => checkStandingPattern(pattern)).toThrow(/name_pattern/);
    }
  });

  it('matches a name against a pattern with * as the only wildcard', () => {
    expect(patternMatches('lab/*', 'lab/x')).toBe(true);
    expect(patternMatches('lab/*', 'lab/a/b')).toBe(true);
    expect(patternMatches('lab/*', 'labs/x')).toBe(false);
    expect(patternMatches('lab/db-*', 'lab/db-prod')).toBe(true);
    expect(patternMatches('lab/db-*', 'lab/web')).toBe(false);
    expect(patternMatches('vm/*/root', 'vm/one/root')).toBe(true);
    expect(patternMatches('vm/*/root', 'vm/one/two/root')).toBe(true);
    expect(patternMatches('lab/x', 'lab/x')).toBe(true);
  });
});

describe('creating and deleting a standing grant', () => {
  it('lets a person with Full access create one, bounded to 1..30 days, and audits it', async () => {
    const grant = await createStandingGrant({
      principal: admin, group: 'test-lab', sink: 'terminal.send', namePattern: 'lab/*', serverId: 'srv-1', days: 7,
    });
    expect(grant).toMatchObject({ group_id: 'g-lab', group_name: 'test-lab', sink: 'terminal.send', name_pattern: 'lab/*', server_id: 'srv-1' });
    expect(Date.parse(`${grant.expires_at.replace(' ', 'T')}Z`) - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    expect(db.grants).toHaveLength(1);
    const entry = auditCalls(AuditActions.SECRET_STANDING_GRANT_CREATE)[0];
    expect(entry.details).toContain('"group":"test-lab"');
    expect(entry.details).toContain('"name_pattern":"lab/*"');
    expect(entry.details).not.toContain('value');
  });

  it('refuses an API key, a person without Full access, and a rule outside the bounds', async () => {
    await expect(createStandingGrant({ principal: apiKey, group: 'test-lab', sink: 'terminal.send', namePattern: 'lab/*' }))
      .rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(createStandingGrant({ principal: member, group: 'test-lab', sink: 'terminal.send', namePattern: 'lab/*' }))
      .rejects.toMatchObject({ status: 403 });
    await expect(createStandingGrant({ principal: admin, group: 'test-lab', sink: 'display.type', namePattern: 'lab/*' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(createStandingGrant({ principal: admin, group: 'test-lab', sink: 'terminal.send', namePattern: '*' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(createStandingGrant({ principal: admin, group: 'test-lab', sink: 'terminal.send', namePattern: 'lab/*', days: 0 }))
      .rejects.toMatchObject({ status: 400 });
    await expect(createStandingGrant({
      principal: admin, group: 'test-lab', sink: 'terminal.send', namePattern: 'lab/*', days: STANDING_GRANT_MAX_DAYS + 1,
    })).rejects.toMatchObject({ status: 400 });
    await expect(createStandingGrant({ principal: admin, group: 'nope', sink: 'terminal.send', namePattern: 'lab/*' }))
      .rejects.toMatchObject({ status: 404 });
    await expect(createStandingGrant({
      principal: admin, group: 'test-lab', sink: 'terminal.send', namePattern: 'lab/*', serverId: 'srv-404',
    })).rejects.toMatchObject({ status: 404 });
    expect(db.grants).toHaveLength(0);
  });

  it('deletes one with Full access and audits it, and refuses an API key', async () => {
    const grant = addGrant();
    await expect(deleteStandingGrant(grant.id, apiKey)).rejects.toMatchObject({ status: 403 });
    await deleteStandingGrant(grant.id, admin);
    expect(db.grants).toHaveLength(0);
    expect(auditCalls(AuditActions.SECRET_STANDING_GRANT_DELETE)[0].details).toContain('"name_pattern":"lab/*"');
    await expect(deleteStandingGrant(grant.id, admin)).rejects.toMatchObject({ status: 404 });
  });
});

describe('a standing grant at use time', () => {
  it('is refused before the grant and allowed after it, audited with the grant id', async () => {
    addSecret('lab/x');
    db.userGroups.push({ user_id: 'user-2', group_id: 'g-lab' });
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"sink"');

    const grant = addGrant();
    await expect(resolveSecretRef('lab/x', { ...term, principal: member }))
      .resolves.toMatchObject({ name: 'lab/x', value: 'lab/x-value' });
    expect(auditCalls(AuditActions.SECRET_USE).at(-1)?.details).toContain(`"via_standing_grant":"${grant.id}"`);
    expect(auditCalls(AuditActions.SECRET_USE).at(-1)?.details).not.toContain('lab/x-value');
  });

  it('lets an API key that belongs to the group do unattended work', async () => {
    addSecret('lab/x', { server_id: 'srv-1', use_group_id: 'g-lab' });
    db.keyGroups.push({ api_key_id: 'key-1', group_id: 'g-lab' });
    addGrant({ server_id: 'srv-1' });
    await expect(resolveSecretRef('lab/x', { ...term, principal: apiKey })).resolves.toMatchObject({ value: 'lab/x-value' });
  });

  it('stops at once when the grant is deleted', async () => {
    addSecret('lab/x');
    db.userGroups.push({ user_id: 'user-2', group_id: 'g-lab' });
    const grant = addGrant();
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).resolves.toBeDefined();
    await deleteStandingGrant(grant.id, admin);
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
  });

  it('ends when the grant expires', async () => {
    addSecret('lab/x');
    db.userGroups.push({ user_id: 'user-2', group_id: 'g-lab' });
    addGrant({ expires_at: '2020-01-01 00:00:00' });
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
    expect(await standingGrantForUse({ principal: member, sink: 'terminal.send', name: 'lab/x', serverId: 'srv-1' })).toBeNull();
  });

  it('gives nothing to a principal outside the grant\'s group', async () => {
    addSecret('lab/x');
    db.userGroups.push({ user_id: 'user-3', group_id: 'g-ops' });
    addGrant({ group_id: 'g-lab' });
    await expect(resolveSecretRef('lab/x', { ...term, principal: outsider })).rejects.toMatchObject({ status: 403 });
  });

  it('only covers names that match the pattern, and only the grant\'s server when it names one', async () => {
    addSecret('lab/x');
    addSecret('prod/y');
    db.userGroups.push({ user_id: 'user-2', group_id: 'g-lab' });
    addGrant({ name_pattern: 'lab/*', server_id: 'srv-1' });
    await expect(resolveSecretRef('prod/y', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
    db.secrets[0].server_id = 'srv-2';
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
  });

  it('fails closed when the grants cannot be read', async () => {
    addSecret('lab/x');
    db.userGroups.push({ user_id: 'user-2', group_id: 'g-lab' });
    addGrant();
    db.failGrants = true;
    expect(await standingGrantForUse({ principal: member, sink: 'terminal.send', name: 'lab/x', serverId: 'srv-1' })).toBeNull();
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
  });

  it('never widens who may use the secret: creator, permission, max uses and expiry still apply', async () => {
    addSecret('lab/x', { use_group_id: null });
    db.userGroups.push({ user_id: 'user-2', group_id: 'g-lab' });
    addGrant();
    // Not the creator and not group-shared: the grant adds the sink, not the right to use the secret.
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"principal"');

    // Group-shared, but the caller lacks Generate and use secrets.
    db.secrets[0].use_group_id = 'g-lab';
    permission.mockImplementation(async () => false);
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"permission"');

    // Group-shared with the permission, but the use cap is spent.
    permission.mockImplementation(async () => true);
    db.secrets[0].max_uses = 1;
    db.secrets[0].use_count = 1;
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"max_uses"');

    // Group-shared and under the cap, but the secret has expired.
    db.secrets[0].max_uses = null;
    db.secrets[0].use_count = 0;
    db.secrets[0].expires_at = '2020-01-01 00:00:00';
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"expired"');

    // Restored, and now the grant is what allows it.
    db.secrets[0].expires_at = null;
    await expect(resolveSecretRef('lab/x', { ...term, principal: member })).resolves.toBeDefined();
  });

  it('adds nothing to a sink that is not grant-only', async () => {
    addSecret('lab/x', { allowed_sinks: '[]' });
    db.userGroups.push({ user_id: 'user-2', group_id: 'g-lab' });
    addGrant({ sink: 'display.type' });
    await expect(resolveSecretRef('lab/x', { sink: 'display.type', serverId: 'srv-1', principal: member }))
      .rejects.toMatchObject({ status: 403 });
  });
});

describe('listing standing grants', () => {
  it('shows only the caller\'s own groups and hides expired ones', async () => {
    addGrant({ id: 'sg-lab' });
    addGrant({ id: 'sg-ops', group_id: 'g-ops' });
    addGrant({ id: 'sg-old', expires_at: '2020-01-01 00:00:00' });
    db.userGroups.push({ user_id: 'user-2', group_id: 'g-lab' });

    const mine = await listMyStandingGrants(member);
    expect(mine.map(g => g.id)).toEqual(['sg-lab']);
    expect(mine[0].group_name).toBe('test-lab');
    expect(await listMyStandingGrants(outsider)).toEqual([]);
  });

  it('fails closed to an empty list when the database errors', async () => {
    addGrant();
    db.userGroups.push({ user_id: 'user-2', group_id: 'g-lab' });
    db.failGrants = true;
    expect(await listMyStandingGrants(member)).toEqual([]);
  });

  it('shows every grant with its group name on the admin page', async () => {
    addGrant({ id: 'sg-lab' });
    addGrant({ id: 'sg-ops', group_id: 'g-ops' });
    const all = await listStandingGrants();
    expect(all.map(g => [g.id, g.group_name])).toEqual([['sg-lab', 'test-lab'], ['sg-ops', 'ops']]);
  });
});
