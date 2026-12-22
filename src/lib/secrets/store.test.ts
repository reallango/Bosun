import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenPayload } from '@/lib/auth/jwt';
import { rqlite } from '@/lib/db/rqlite-client';
import { hasPermission } from '@/lib/permissions/authorize';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { notify } from '@/lib/notifications/store';
import { decrypt } from '@/lib/crypto/keys';
import {
  GRANT_ONLY_SINKS, SECRET_RATE_PER_HOUR, SECRET_RATE_PER_MINUTE, SECRET_SINKS, DEFAULT_SECRET_SINKS, SecretError, setSecretGroupShare, setSecretSinkGrant,
  createSecret, deleteSecret, deleteSecretsByInstance, isSecretSink, isoTimestamp, listMyGroupSharing, listSecrets,
  resolveSecretRef, revealSecret, updateSecretExpiry,
} from './store';

vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'test-master-key-for-secret-store' }));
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
const bell = vi.mocked(notify);

interface Row {
  id: string; name: string; value_enc: string; description: string | null; server_id: string | null;
  created_by: string; allowed_sinks: string; use_by: string; use_group_id: string | null;
  instance_id?: string | null;
  max_uses: number | null; use_count: number;
  notify_on_use: number; expires_at: string | null; created_at: string; updated_at: string; last_used_at: string | null;
}
interface UseRow { id: string; secret_id: string; used_at: number; sink: string; server_id: string | null; target: string | null; principal: string; outcome: string; reason: string | null }

const db = {
  secrets: [] as Row[], uses: [] as UseRow[], servers: new Set(['srv-1', 'srv-2']),
  groups: [] as Array<{ id: string; name: string; description?: string | null }>,
  userGroups: [] as Array<{ user_id: string; group_id: string }>,
  keyGroups: [] as Array<{ api_key_id: string; group_id: string }>,
};

function token(role: string, userId: string, authType?: 'session' | 'api_key'): TokenPayload {
  return { userId, username: userId, role, authType };
}
const user = token('admin', 'user-1', 'session');
const otherUser = token('operator', 'user-2', 'session');
const apiKey = token('operator', 'apikey:key-1', 'api_key');
const sqlTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const isoTime = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

beforeEach(() => {
  db.secrets.length = 0;
  db.uses.length = 0;
  db.groups.length = 0;
  db.userGroups.length = 0;
  db.keyGroups.length = 0;
  vi.clearAllMocks();
  permission.mockImplementation(async (p, perm) => p.role === 'admin' || ['secrets.use', 'secrets.manage', 'secrets.import'].includes(perm));
  query.mockImplementation(async (sql: string, params?: unknown[]): Promise<any> => {
    const p = params ?? [];
    if (sql.includes('FROM servers WHERE id = ?')) {
      return { values: db.servers.has(String(p[0])) ? [[p[0]]] : [] };
    }
    if (sql.includes('SELECT name FROM permission_groups WHERE id = ?')) {
      const g = db.groups.find(x => x.id === p[0]);
      return { values: g ? [[g.name]] : [] };
    }
    if (sql.includes('SELECT g.id, g.name, g.description') && sql.includes('JOIN user_groups')) {
      const ids = new Set(db.userGroups.filter(m => m.user_id === p[0]).map(m => m.group_id));
      return { rows: db.groups.filter(g => ids.has(g.id)).sort((a, b) => a.name.localeCompare(b.name)) };
    }
    if (sql.includes('SELECT g.id, g.name, g.description') && sql.includes('JOIN api_key_groups')) {
      const ids = new Set(db.keyGroups.filter(m => m.api_key_id === p[0]).map(m => m.group_id));
      return { rows: db.groups.filter(g => ids.has(g.id)).sort((a, b) => a.name.localeCompare(b.name)) };
    }
    if (sql.includes('FROM permission_groups WHERE id = ?')) {
      return { rows: db.groups.filter(g => g.id === p[0]) };
    }
    if (sql.includes('FROM permission_groups WHERE name = ?')) {
      return { rows: db.groups.filter(g => g.name === p[0]) };
    }
    if (sql.includes('FROM permission_groups WHERE id IN')) {
      const ids = new Set(p.map(String));
      return { rows: db.groups.filter(g => ids.has(g.id)) };
    }
    if (sql.includes('FROM user_groups')) {
      const hit = db.groups.some(g => g.id === p[1]) && db.userGroups.some(m => m.user_id === p[0] && m.group_id === p[1]);
      return { values: hit ? [[1]] : [] };
    }
    if (sql.includes('FROM api_key_groups')) {
      const hit = db.groups.some(g => g.id === p[1]) && db.keyGroups.some(m => m.api_key_id === p[0] && m.group_id === p[1]);
      return { values: hit ? [[1]] : [] };
    }
    if (sql.includes('FROM secrets WHERE use_group_id IN')) {
      const ids = new Set(p.map(String));
      return { rows: [...db.secrets].filter(r => r.use_group_id && ids.has(r.use_group_id)).sort((a, b) => a.name.localeCompare(b.name)) };
    }
    if (sql.includes('FROM secrets WHERE instance_id = ?')) {
      return { rows: [...db.secrets].filter(r => r.instance_id === p[0]).sort((a, b) => a.name.localeCompare(b.name)) };
    }
    if (sql.includes('FROM secrets WHERE name = ?')) {
      return { rows: db.secrets.filter(r => r.name === p[0]) };
    }
    if (sql.includes('FROM secrets ORDER BY name')) {
      return { rows: [...db.secrets].sort((a, b) => a.name.localeCompare(b.name)) };
    }
    if (sql.includes('FROM secrets WHERE expires_at IS NOT NULL AND expires_at <= ?')) {
      return { rows: db.secrets.filter(r => r.expires_at !== null && r.expires_at <= String(p[0])) };
    }
    if (sql.includes('FROM secret_uses')) {
      const success = sql.includes("outcome = 'success'");
      const count = db.uses.filter(u => u.secret_id === p[0] && u.outcome === (success ? 'success' : 'denied') && u.used_at >= Number(p[1])).length;
      return { values: [[count]] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  });
  execute.mockImplementation(async (sql: string, params?: unknown[]): Promise<any> => {
    const p = params ?? [];
    if (sql.includes('INSERT INTO secrets')) {
      if (db.secrets.some(r => r.name === p[1])) throw new Error('UNIQUE constraint failed: secrets.name');
      db.secrets.push({
        id: String(p[0]), name: String(p[1]), value_enc: String(p[2]), description: p[3] as string | null,
        server_id: p[4] as string | null, created_by: String(p[5]), allowed_sinks: String(p[6]), use_by: String(p[7]),
        max_uses: p[8] as number | null, use_count: 0, notify_on_use: Number(p[9]), expires_at: p[10] as string | null,
        use_group_id: p[11] as string | null, instance_id: (p[12] as string | null) ?? null,
        created_at: '2026-12-02 00:00:00', updated_at: '2026-12-02 00:00:00', last_used_at: null,
      });
      return { rows_affected: 1 };
    }
    if (sql.includes('UPDATE secrets SET use_group_id')) {
      const row = db.secrets.find(r => r.id === p[2]);
      if (!row) return { rows_affected: 0 };
      row.use_group_id = p[0] as string | null;
      if (p[1] !== null && p[1] !== undefined) row.use_by = 'creator';
      row.updated_at = '2026-12-02 00:00:03';
      return { rows_affected: 1 };
    }
    if (sql.includes('UPDATE secrets SET allowed_sinks')) {
      const row = db.secrets.find(r => r.id === p[1]);
      if (!row) return { rows_affected: 0 };
      row.allowed_sinks = String(p[0]);
      return { rows_affected: 1 };
    }
    if (sql.includes('UPDATE secrets SET expires_at')) {
      const row = db.secrets.find(r => r.id === p[1]);
      if (!row) return { rows_affected: 0 };
      row.expires_at = p[0] as string | null;
      row.updated_at = '2026-12-02 00:00:02';
      return { rows_affected: 1 };
    }
    if (sql.includes('UPDATE secrets SET use_count')) {
      const row = db.secrets.find(r => r.id === p[0]);
      if (!row) return { rows_affected: 0 };
      if (row.max_uses !== null && row.use_count >= row.max_uses) return { rows_affected: 0 };
      row.use_count += 1;
      row.last_used_at = '2026-12-02 00:00:01';
      return { rows_affected: 1 };
    }
    if (sql.includes('INSERT INTO secret_uses')) {
      db.uses.push({
        id: String(p[0]), secret_id: String(p[1]), used_at: Number(p[2]), sink: String(p[3]),
        server_id: p[4] as string | null, target: p[5] as string | null, principal: String(p[6]),
        outcome: String(p[7]), reason: p[8] as string | null,
      });
      return { rows_affected: 1 };
    }
    if (sql.includes('DELETE FROM secrets WHERE id = ? AND expires_at IS NOT NULL AND expires_at <= ?')) {
      const i = db.secrets.findIndex(r => r.id === p[0] && r.expires_at !== null && r.expires_at <= String(p[1]));
      if (i < 0) return { rows_affected: 0 };
      db.secrets.splice(i, 1);
      return { rows_affected: 1 };
    }
    if (sql.includes('DELETE FROM secrets WHERE id = ?')) {
      const i = db.secrets.findIndex(r => r.id === p[0]);
      if (i >= 0) db.secrets.splice(i, 1);
      return { rows_affected: i >= 0 ? 1 : 0 };
    }
    throw new Error(`Unexpected execute: ${sql}`);
  });
});

async function make(name: string, value = 'Zq7!unique-value', extra: Partial<Parameters<typeof createSecret>[0]> = {}) {
  return createSecret({ principal: user, name, value, ...extra });
}

function auditCalls(action: string) {
  return audit.mock.calls.map(([entry]) => entry).filter(e => e.action === action);
}

describe('storage and encryption', () => {
  it('never stores or returns the plaintext', async () => {
    const value = 'Zq7!unique-value';
    const meta = await make('vm/test/one', value);
    const insert = execute.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO secrets'))!;
    const encrypted = String(insert[1]![2]);
    expect(encrypted).not.toContain(value);
    expect(decrypt(encrypted, 'test-master-key-for-secret-store')).toBe(value);
    expect(JSON.stringify(meta)).not.toContain(value);
    expect(meta.length).toBe(value.length);
  });

  it('generates a value when none is given and returns only its length', async () => {
    const meta = await createSecret({ principal: user, name: 'generated/one', length: 24, charset: 'alnum_symbols' });
    expect(meta.length).toBe(24);
    expect(meta).not.toHaveProperty('value');
    const stored = db.secrets.find(r => r.name === 'generated/one')!;
    const value = decrypt(stored.value_enc, 'test-master-key-for-secret-store');
    expect(value).toHaveLength(24);
    expect(value).toMatch(/[A-Z]/);
    expect(value).toMatch(/[a-z]/);
    expect(value).toMatch(/[0-9]/);
    expect(auditCalls(AuditActions.SECRET_GENERATE)).toHaveLength(1);
  });

  it('lists names and lengths but never values', async () => {
    await make('one', 'first-unique-value');
    await make('two', 'second-unique-value');
    const list = await listSecrets(user);
    expect(list.map(s => s.name)).toEqual(['one', 'two']);
    expect(list.every(s => s.length !== null)).toBe(true);
    const json = JSON.stringify(list);
    expect(json).not.toContain('first-unique-value');
    expect(json).not.toContain('second-unique-value');
  });

  it('refuses a duplicate name', async () => {
    await make('same');
    await expect(make('same')).rejects.toMatchObject({ status: 409 });
  });
});

describe('creator binding and API-key use', () => {
  it('only the creator may use a creator-bound secret', async () => {
    await make('bound/one', 'Zq7!bound-value');
    await expect(resolveSecretRef('bound/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: otherUser }))
      .rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED)).toHaveLength(1);
    const resolved = await resolveSecretRef('bound/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user });
    expect(resolved.value).toBe('Zq7!bound-value');
  });

  it('a UI-created secret is refused to an API key until the creator allows API use on a server', async () => {
    await make('ui/default', 'Zq7!default-value');
    await expect(resolveSecretRef('ui/default', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: apiKey }))
      .rejects.toMatchObject({ status: 403 });

    await make('ui/allowed', 'Zq7!allowed-value', { useBy: 'any_with_permission', serverId: 'srv-1' });
    const resolved = await resolveSecretRef('ui/allowed', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: apiKey });
    expect(resolved.value).toBe('Zq7!allowed-value');
  });

  it('an API key cannot create a secret for other principals to use', async () => {
    await expect(createSecret({ principal: apiKey, name: 'api/broad', serverId: 'srv-1', useBy: 'any_with_permission' }))
      .rejects.toMatchObject({ status: 403 });
  });

  it('an API key cannot use a secret without a server, even when it created it', async () => {
    await createSecret({ principal: apiKey, name: 'api/global' });
    await expect(resolveSecretRef('api/global', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: apiKey }))
      .rejects.toMatchObject({ status: 403 });
  });

  it('refuses a secret on another server', async () => {
    await make('scoped/one', 'Zq7!scoped-value', { serverId: 'srv-1' });
    await expect(resolveSecretRef('scoped/one', { sink: 'display.type', serverId: 'srv-2', target: 'vm-2', principal: user }))
      .rejects.toMatchObject({ status: 403 });
    const denial = auditCalls(AuditActions.SECRET_USE_DENIED)[0];
    expect(denial.details).toContain('server');
    expect(denial.details).not.toContain('Zq7!scoped-value');
  });
});

describe('importing a value with secrets.import', () => {
  it('refuses a value from an API key with only secrets.use, while generating still works', async () => {
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    await expect(createSecret({ principal: apiKey, name: 'api/import/denied', value: 'Zq7!import-value', serverId: 'srv-1' }))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('Import secret values') });
    expect(db.secrets).toHaveLength(0);

    const meta = await createSecret({ principal: apiKey, name: 'api/import/generated', serverId: 'srv-1' });
    expect(meta.length).toBeGreaterThan(0);
    expect(db.secrets.map(r => r.name)).toEqual(['api/import/generated']);
  });

  it('accepts a value for the allowed server and refuses another server', async () => {
    permission.mockImplementation(async (_p, perm, server) =>
      perm === 'secrets.use' || (perm === 'secrets.import' && server === 'srv-1'));
    await expect(createSecret({ principal: apiKey, name: 'api/import/ok', value: 'Zq7!import-value', serverId: 'srv-1' }))
      .resolves.toMatchObject({ name: 'api/import/ok' });
    await expect(createSecret({ principal: apiKey, name: 'api/import/other', value: 'Zq7!import-value', serverId: 'srv-2' }))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('Import secret values') });
    expect(db.secrets.map(r => r.name)).toEqual(['api/import/ok']);
  });

  it('needs secrets.import for all servers when the secret has no server', async () => {
    permission.mockImplementation(async (_p, perm, server) =>
      perm === 'secrets.use' || (perm === 'secrets.import' && !server));
    await expect(createSecret({ principal: apiKey, name: 'api/import/global', value: 'Zq7!import-value' }))
      .resolves.toMatchObject({ name: 'api/import/global' });
  });

  it('leaves a signed-in user unchanged: only secrets.use is needed', async () => {
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    await expect(createSecret({ principal: otherUser, name: 'user/import', value: 'Zq7!import-value', serverId: 'srv-1' }))
      .resolves.toMatchObject({ name: 'user/import' });
  });

  it('audits an imported value with imported: true and a generated one without it', async () => {
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use' || perm === 'secrets.import');
    await createSecret({ principal: apiKey, name: 'api/import/audit', value: 'Zq7!import-value', serverId: 'srv-1' });
    const imported = auditCalls(AuditActions.SECRET_CREATE)[0];
    expect(imported.details).toContain('"imported":true');
    expect(imported.details).not.toContain('Zq7!import-value');

    await createSecret({ principal: apiKey, name: 'api/import/audit-gen', serverId: 'srv-1' });
    expect(auditCalls(AuditActions.SECRET_GENERATE)[0].details).not.toContain('imported');
  });
});

describe('the sink allowlist', () => {
  it('knows exactly display.type, terminal.send, server.login and vm.cloud_init', () => {
    expect(SECRET_SINKS).toEqual(['display.type', 'terminal.send', 'server.login', 'vm.cloud_init']);
    expect(DEFAULT_SECRET_SINKS).toEqual(['display.type', 'server.login', 'vm.cloud_init']);
    expect(isSecretSink('display.type')).toBe(true);
    expect(isSecretSink('terminal.send')).toBe(true);
    expect(isSecretSink('server.login')).toBe(true);
    expect(isSecretSink('vm.cloud_init')).toBe(true);
    expect(GRANT_ONLY_SINKS).not.toContain('vm.cloud_init');
    for (const sink of ['server.command', 'server.exec', 'terminal', 'widget.action', 'widget.script', 'dataset', 'stack.env', 'schedule', 'notification', 'webhook', 'http', 'file.write']) {
      expect(isSecretSink(sink)).toBe(false);
    }
  });

  it.each([
    'server.command', 'server.exec', 'terminal', 'widget.action', 'widget.script', 'dataset', 'stack.env',
    'schedule', 'notification', 'webhook', 'http', 'file.write',
  ])('refuses the %s sink', async sink => {
    await make('sink/one', 'Zq7!sink-value');
    await expect(resolveSecretRef('sink/one', { sink, serverId: 'srv-1', target: 'vm-1', principal: user }))
      .rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"sink"');
  });

  it('refuses a sink that is not on the row even if it is globally known', async () => {
    await make('sink/row', 'Zq7!row-value');
    db.secrets[0].allowed_sinks = '["display.type"]';
    await expect(resolveSecretRef('sink/row', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user }))
      .resolves.toMatchObject({ name: 'sink/row' });
    db.secrets[0].allowed_sinks = '[]';
    await expect(resolveSecretRef('sink/row', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user }))
      .rejects.toMatchObject({ status: 403 });
  });
});

describe('the vm.cloud_init sink', () => {
  const vm = { sink: 'vm.cloud_init', serverId: 'srv-1', target: 'web-1' };

  it('is on a new secret by default and resolves the value for the VM it creates', async () => {
    await make('vm/one', 'Zq7!vm-value', { serverId: 'srv-1' });
    expect(JSON.parse(db.secrets[0].allowed_sinks)).toEqual(['display.type', 'server.login', 'vm.cloud_init']);
    await expect(resolveSecretRef('vm/one', { ...vm, principal: user })).resolves.toMatchObject({ name: 'vm/one', value: 'Zq7!vm-value' });
    expect(db.uses.at(-1)).toMatchObject({ sink: 'vm.cloud_init', target: 'web-1', outcome: 'success' });
    expect(auditCalls(AuditActions.SECRET_USE).at(-1)?.details).toContain('"sink":"vm.cloud_init"');
  });

  it('fails closed on the wrong server', async () => {
    await make('vm/server', 'Zq7!vm-value', { serverId: 'srv-1' });
    await expect(resolveSecretRef('vm/server', { ...vm, serverId: 'srv-2', principal: user })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"server"');
  });

  it('fails closed for another creator', async () => {
    await make('vm/creator', 'Zq7!vm-value');
    await expect(resolveSecretRef('vm/creator', { ...vm, principal: otherUser })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"principal"');
  });

  it('fails closed when the secret has expired', async () => {
    await make('vm/expired', 'Zq7!vm-value');
    db.secrets[0].expires_at = sqlTime(Date.now() - 1000);
    await expect(resolveSecretRef('vm/expired', { ...vm, principal: user })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"expired"');
  });

  it('fails closed when max_uses is exhausted', async () => {
    await make('vm/capped', 'Zq7!vm-value', { maxUses: 1 });
    db.secrets[0].use_count = 1;
    await expect(resolveSecretRef('vm/capped', { ...vm, principal: user })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"max_uses"');
  });

  it('fails closed on an old secret whose stored sinks do not include it', async () => {
    await make('vm/old', 'Zq7!vm-value', { serverId: 'srv-1' });
    db.secrets[0].allowed_sinks = '["display.type"]';
    await expect(resolveSecretRef('vm/old', { ...vm, principal: user })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"sink"');
  });
});

describe('the server.login sink', () => {
  const login = (serverId: string | null = null, principal: TokenPayload = user) =>
    ({ sink: 'server.login', serverId, target: 'new-host.test', principal });

  it('is on for a new secret by default', async () => {
    await make('login/default', 'Zq7!login-value');
    expect(JSON.parse(db.secrets[0].allowed_sinks)).toEqual(['display.type', 'server.login', 'vm.cloud_init']);
  });

  it('lets an API key use its own server-less secret, which every other sink still refuses', async () => {
    await createSecret({ principal: apiKey, name: 'login/key', value: 'Zq7!login-value' });
    await expect(resolveSecretRef('login/key', login(null, apiKey))).resolves.toMatchObject({ value: 'Zq7!login-value' });
    await expect(resolveSecretRef('login/key', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: apiKey }))
      .rejects.toMatchObject({ status: 403 });
    expect(db.uses.at(-1)?.reason).toBe('server_required');
    await expect(resolveSecretRef('login/key', { sink: 'display.type', serverId: null, target: 'new-host.test', principal: apiKey }))
      .rejects.toMatchObject({ status: 403 });
    expect(db.uses.at(-1)?.reason).toBe('server_required');
  });

  it('lets a server-limited secret provision a new host when the caller can use secrets on that server', async () => {
    await make('login/one', 'Zq7!login-value', { serverId: 'srv-1' });
    permission.mockClear();
    await expect(resolveSecretRef('login/one', login(null))).resolves.toMatchObject({ value: 'Zq7!login-value' });
    expect(permission).toHaveBeenCalledWith(user, 'secrets.use', 'srv-1');
    await expect(resolveSecretRef('login/one', login('srv-1'))).resolves.toMatchObject({ value: 'Zq7!login-value' });
  });

  it('lets a group-shared, server-limited secret provision a new host for a member with secrets.use on that server', async () => {
    db.groups.push({ id: 'lab-agents', name: 'lab-agents' });
    db.keyGroups.push({ api_key_id: 'key-1', group_id: 'lab-agents' });
    db.userGroups.push({ user_id: 'user-2', group_id: 'lab-agents' });
    await createSecret({
      principal: apiKey, name: 'lab/inst/admin', value: 'Zq7!login-value', serverId: 'srv-1', useGroup: 'lab-agents',
    });
    permission.mockClear();
    await expect(resolveSecretRef('lab/inst/admin', login(null, otherUser))).resolves.toMatchObject({ value: 'Zq7!login-value' });
    expect(permission).toHaveBeenCalledWith(otherUser, 'secrets.use', 'srv-1');
    const entry = auditCalls(AuditActions.SECRET_USE).at(-1);
    expect(entry?.details).toContain('server.login');
    expect(entry?.details).not.toContain('Zq7!login-value');
  });

  it('refuses a server-limited secret for a new host when the caller lacks secrets.use on its server', async () => {
    await createSecret({ principal: otherUser, name: 'login/no-perm', value: 'Zq7!login-value', serverId: 'srv-1' });
    permission.mockImplementation(async (_p, perm, serverId) => perm === 'secrets.manage'
      || (perm === 'secrets.use' && serverId !== 'srv-1'));
    const err = await resolveSecretRef('login/no-perm', login(null, otherUser)).catch(e => e);
    expect(err).toMatchObject({ status: 403 });
    expect(db.uses.at(-1)?.reason).toBe('permission');
    expect(err.message).toContain('Generate and use secrets');
  });

  it('still refuses a secret limited to another server when provisioning an existing server', async () => {
    await make('login/other-server', 'Zq7!login-value', { serverId: 'srv-1' });
    const err = await resolveSecretRef('login/other-server', login('srv-2')).catch(e => e);
    expect(err).toMatchObject({ status: 403 });
    expect(db.uses.at(-1)?.reason).toBe('server');
    expect(err.message).toContain('own server');
  });

  it('fails closed for another creator', async () => {
    await make('login/other', 'Zq7!login-value');
    const err = await resolveSecretRef('login/other', login(null, otherUser)).catch(e => e);
    expect(err).toMatchObject({ status: 403 });
    expect(db.uses.at(-1)?.reason).toBe('principal');
    expect(err.message).not.toContain('Zq7!login-value');
  });

  it('fails closed when expired', async () => {
    await make('login/expired', 'Zq7!login-value', { expiresInHours: 1 });
    db.secrets[0].expires_at = sqlTime(Date.now() - 1000);
    await expect(resolveSecretRef('login/expired', login())).rejects.toMatchObject({ status: 403 });
    expect(db.uses.at(-1)?.reason).toBe('expired');
  });

  it('fails closed when the use cap is exhausted', async () => {
    await make('login/capped', 'Zq7!login-value', { maxUses: 1 });
    await expect(resolveSecretRef('login/capped', login())).resolves.toBeTruthy();
    await expect(resolveSecretRef('login/capped', login())).rejects.toMatchObject({ status: 403 });
    expect(db.uses.at(-1)?.reason).toBe('max_uses');
  });

  it('fails closed when the sink is not on the row', async () => {
    await make('login/row', 'Zq7!login-value');
    db.secrets[0].allowed_sinks = '["display.type"]';
    await expect(resolveSecretRef('login/row', login())).rejects.toMatchObject({ status: 403 });
    expect(db.uses.at(-1)?.reason).toBe('sink');
  });

  it('audits the sink, target, name and length but never the value', async () => {
    await make('login/audit', 'Zq7!login-value');
    await resolveSecretRef('login/audit', login());
    const entry = auditCalls(AuditActions.SECRET_USE)[0];
    expect(entry.details).toContain('server.login');
    expect(entry.details).toContain('new-host.test');
    expect(entry.details).toContain('"length":15');
    expect(entry.details).not.toContain('Zq7!login-value');
  });
});

describe('the terminal.send grant', () => {
  const term = { sink: 'terminal.send', serverId: 'srv-1', target: 'sess-1' };

  it('is off for a new secret, and for the creator, until a person grants it', async () => {
    await make('term/one', 'Zq7!term-value');
    expect(JSON.parse(db.secrets[0].allowed_sinks)).toEqual(['display.type', 'server.login', 'vm.cloud_init']);
    await expect(resolveSecretRef('term/one', { ...term, principal: user })).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"sink"');
  });

  it('is refused to an API key, which cannot grant itself a use', async () => {
    await make('term/two', 'Zq7!term-value', { serverId: 'srv-1' });
    await expect(setSecretSinkGrant('term/two', 'terminal.send', 1, apiKey)).rejects.toMatchObject({ status: 403 });
    expect(JSON.parse(db.secrets[0].allowed_sinks)).toEqual(['display.type', 'server.login', 'vm.cloud_init']);
  });

  it('needs secrets.manage and a known grant-only sink and a sane duration', async () => {
    await make('term/three', 'Zq7!term-value', { serverId: 'srv-1' });
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    await expect(setSecretSinkGrant('term/three', 'terminal.send', 1, otherUser)).rejects.toMatchObject({ status: 403 });
    permission.mockImplementation(async () => true);
    await expect(setSecretSinkGrant('term/three', 'display.type', 1, user)).rejects.toBeInstanceOf(SecretError);
    await expect(setSecretSinkGrant('term/three', 'terminal.send', 0, user)).rejects.toBeInstanceOf(SecretError);
    await expect(setSecretSinkGrant('term/three', 'terminal.send', 25, user)).rejects.toBeInstanceOf(SecretError);
  });

  it('lets the creator use the secret in a terminal while the grant lasts, shows it in the list, and audits it', async () => {
    await make('term/four', 'Zq7!term-value', { serverId: 'srv-1' });
    const meta = await setSecretSinkGrant('term/four', 'terminal.send', 2, user);
    expect(meta.sink_grants).toHaveLength(1);
    expect(meta.allowed_sinks).toEqual(['display.type', 'server.login', 'vm.cloud_init', 'terminal.send']);
    const left = Date.parse(meta.sink_grants[0].expires_at) - Date.now();
    expect(left).toBeGreaterThan(1.9 * 3_600_000);
    expect(left).toBeLessThanOrEqual(2 * 3_600_000);
    expect(auditCalls(AuditActions.SECRET_UPDATE).at(-1)?.details).toContain('"granted_until"');
    await expect(resolveSecretRef('term/four', { ...term, principal: user })).resolves.toMatchObject({ value: 'Zq7!term-value' });
    expect(db.uses.at(-1)).toMatchObject({ sink: 'terminal.send', target: 'sess-1', outcome: 'success' });
  });

  it('stops working when the grant expires and when it is revoked', async () => {
    await make('term/five', 'Zq7!term-value', { serverId: 'srv-1' });
    db.secrets[0].allowed_sinks = JSON.stringify(['display.type', `terminal.send@${new Date(Date.now() - 1000).toISOString()}`]);
    await expect(resolveSecretRef('term/five', { ...term, principal: user })).rejects.toMatchObject({ status: 403 });
    await setSecretSinkGrant('term/five', 'terminal.send', 1, user);
    await expect(resolveSecretRef('term/five', { ...term, principal: user })).resolves.toBeDefined();
    const revoked = await setSecretSinkGrant('term/five', 'terminal.send', null, user);
    expect(revoked.sink_grants).toEqual([]);
    expect(JSON.parse(db.secrets[0].allowed_sinks)).toEqual(['display.type']);
    await expect(resolveSecretRef('term/five', { ...term, principal: user })).rejects.toMatchObject({ status: 403 });
  });

  it('a second grant replaces the first and never duplicates the entry', async () => {
    await make('term/six', 'Zq7!term-value', { serverId: 'srv-1' });
    await setSecretSinkGrant('term/six', 'terminal.send', 1, user);
    await setSecretSinkGrant('term/six', 'terminal.send', 3, user);
    expect(JSON.parse(db.secrets[0].allowed_sinks).filter((e: string) => e.startsWith('terminal.send'))).toHaveLength(1);
  });

  it('a bare terminal.send entry on a row is not a grant (it must carry an expiry)', async () => {
    await make('term/seven', 'Zq7!term-value', { serverId: 'srv-1' });
    db.secrets[0].allowed_sinks = '["display.type","terminal.send"]';
    await expect(resolveSecretRef('term/seven', { ...term, principal: user })).rejects.toMatchObject({ status: 403 });
  });
});

describe('use caps, rate limits and audit', () => {
  it('enforces max_uses', async () => {
    await make('cap/one', 'Zq7!cap-value', { maxUses: 1 });
    await expect(resolveSecretRef('cap/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user })).resolves.toBeTruthy();
    await expect(resolveSecretRef('cap/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user }))
      .rejects.toMatchObject({ status: 403 });
  });

  it('enforces the per-minute rate limit', async () => {
    await make('rate/minute', 'Zq7!rate-value');
    const id = db.secrets[0].id;
    for (let i = 0; i < SECRET_RATE_PER_MINUTE; i++) {
      db.uses.push({ id: `u${i}`, secret_id: id, used_at: Date.now(), sink: 'display.type', server_id: 'srv-1', target: 'vm-1', principal: '{}', outcome: 'success', reason: null });
    }
    await expect(resolveSecretRef('rate/minute', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user }))
      .rejects.toMatchObject({ status: 429 });
  });

  it('enforces the hourly rate limit', async () => {
    await make('rate/hour', 'Zq7!hour-value');
    const id = db.secrets[0].id;
    for (let i = 0; i < SECRET_RATE_PER_HOUR; i++) {
      db.uses.push({ id: `h${i}`, secret_id: id, used_at: Date.now() - 120_000, sink: 'display.type', server_id: 'srv-1', target: 'vm-1', principal: '{}', outcome: 'success', reason: null });
    }
    await expect(resolveSecretRef('rate/hour', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user }))
      .rejects.toMatchObject({ status: 429 });
  });

  it('audits a use with the sink, server, target and principal but not the value', async () => {
    await make('audit/one', 'Zq7!audit-value');
    await resolveSecretRef('audit/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user });
    const entry = auditCalls(AuditActions.SECRET_USE)[0];
    expect(entry.serverId).toBe('srv-1');
    expect(entry.details).toContain('display.type');
    expect(entry.details).toContain('vm-1');
    expect(entry.details).toContain('user-1');
    expect(entry.details).not.toContain('Zq7!audit-value');
  });

  it('notifies the creator on use when asked', async () => {
    await make('notify/one', 'Zq7!notify-value', { notifyOnUse: true });
    await resolveSecretRef('notify/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user });
    expect(bell).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(bell.mock.calls[0][0])).not.toContain('Zq7!notify-value');
  });

  it('raises an admin notification after repeated denials', async () => {
    await make('deny/one', 'Zq7!deny-value');
    for (let i = 0; i < 3; i++) {
      await expect(resolveSecretRef('deny/one', { sink: 'terminal', serverId: 'srv-1', target: 'vm-1', principal: user })).rejects.toBeTruthy();
    }
    expect(bell).toHaveBeenCalled();
    expect(bell.mock.calls.at(-1)?.[0]).toMatchObject({ audience: 'admin' });
  });
});

describe('permissions and reveal', () => {
  it('refuses use without secrets.use', async () => {
    permission.mockResolvedValue(false);
    await expect(createSecret({ principal: otherUser, name: 'no/use' })).rejects.toMatchObject({ status: 403 });
  });

  it('refuses delete without secrets.manage', async () => {
    await make('manage/one');
    permission.mockResolvedValue(false);
    await expect(deleteSecret('manage/one', otherUser)).rejects.toMatchObject({ status: 403 });
  });

  it('refuses reveal to an API key even with permission', async () => {
    await make('reveal/api');
    await expect(revealSecret('reveal/api', apiKey)).rejects.toMatchObject({ status: 403 });
  });

  it('reveals to a signed-in user with secrets.manage and audits it', async () => {
    await make('reveal/user', 'Zq7!reveal-value');
    const out = await revealSecret('reveal/user', user);
    expect(out.value).toBe('Zq7!reveal-value');
    const entry = auditCalls(AuditActions.SECRET_REVEAL)[0];
    expect(entry.action).toBe('secret.reveal');
    expect(entry.details).not.toContain('Zq7!reveal-value');
  });

  it('deletes a secret and audits it', async () => {
    await make('delete/one');
    const meta = await deleteSecret('delete/one', user);
    expect(meta.name).toBe('delete/one');
    expect(db.secrets).toHaveLength(0);
    expect(auditCalls(AuditActions.SECRET_DELETE)).toHaveLength(1);
  });

  it('lets the creating API key delete its own secret with only secrets.use', async () => {
    await createSecret({ principal: apiKey, name: 'api/own', value: 'Zq7!own-value', serverId: 'srv-1' });
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    const meta = await deleteSecret('api/own', apiKey);
    expect(meta.name).toBe('api/own');
    expect(db.secrets).toHaveLength(0);
    const entry = auditCalls(AuditActions.SECRET_DELETE)[0];
    expect(entry.details).toContain('"deleted_as":"creator"');
    expect(entry.details).toContain('"length":13');
    expect(entry.details).toContain('"type":"api_key"');
    expect(entry.details).not.toContain('Zq7!own-value');
  });

  it('refuses another API key deleting someone else\'s secret without secrets.manage', async () => {
    const otherApiKey = token('operator', 'apikey:key-2', 'api_key');
    await createSecret({ principal: apiKey, name: 'api/other', serverId: 'srv-1' });
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    await expect(deleteSecret('api/other', otherApiKey)).rejects.toMatchObject({ status: 403 });
    expect(db.secrets).toHaveLength(1);
  });

  it('refuses a user deleting someone else\'s secret without secrets.manage', async () => {
    await createSecret({ principal: apiKey, name: 'api/user-try', serverId: 'srv-1' });
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    await expect(deleteSecret('api/user-try', otherUser)).rejects.toMatchObject({ status: 403 });
    expect(db.secrets).toHaveLength(1);
  });

  it('lets a manager delete anyone\'s secret', async () => {
    await createSecret({ principal: otherUser, name: 'managed/one', serverId: 'srv-1' });
    const manager = token('operator', 'user-3', 'session');
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.manage');
    const meta = await deleteSecret('managed/one', manager);
    expect(meta.name).toBe('managed/one');
    expect(db.secrets).toHaveLength(0);
    const entry = auditCalls(AuditActions.SECRET_DELETE)[0];
    expect(entry.details).toContain('"deleted_as":"manager"');
    expect(entry.details).toContain('"principal"');
    expect(entry.details).not.toContain('"deleted_as":"creator"');
  });

  it('a creator with only secrets.manage deletes as a manager', async () => {
    await createSecret({ principal: otherUser, name: 'managed/own', serverId: 'srv-1' });
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.manage');
    await deleteSecret('managed/own', otherUser);
    expect(auditCalls(AuditActions.SECRET_DELETE)[0].details).toContain('"deleted_as":"manager"');
  });
});

describe('instance label', () => {
  it('stores the label, returns it and never changes the use policy', async () => {
    const meta = await make('inst/one', 'Zq7!inst-value', { instance: 'lab-a' });
    expect(meta.instance).toBe('lab-a');
    expect(meta.use_by).toBe('creator');
    expect(db.secrets[0].instance_id).toBe('lab-a');
    const list = await listSecrets(user);
    expect(list[0].instance).toBe('lab-a');
    expect(JSON.stringify(list)).not.toContain('Zq7!inst-value');
  });

  it('leaves a secret without a label unlabelled', async () => {
    const meta = await make('inst/none');
    expect(meta.instance).toBeNull();
    expect(db.secrets[0].instance_id).toBeNull();
  });

  it('accepts a 64-character label', async () => {
    const label = 'a'.repeat(64);
    const meta = await make('inst/long', 'Zq7!long-value', { instance: label });
    expect(meta.instance).toBe(label);
  });

  it.each(['Lab-A', '-lab', '.lab', 'lab a', 'lab/a', 'lab:a', 'a'.repeat(65)])('refuses the label %s', async value => {
    await expect(createSecret({ principal: user, name: 'inst/bad', instance: value })).rejects.toMatchObject({ status: 400 });
    expect(db.secrets).toHaveLength(0);
  });

  it('lists only one instance and never names the other', async () => {
    await make('inst/a1', 'Zq7!a-value', { instance: 'lab-a' });
    await make('inst/b1', 'Zq7!b-value', { instance: 'lab-b' });
    const onlyA = await listSecrets(user, { instance: 'lab-a' });
    expect(onlyA.map(s => s.name)).toEqual(['inst/a1']);
    expect(JSON.stringify(onlyA)).not.toContain('inst/b1');
    expect((await listSecrets(user)).map(s => s.name)).toEqual(['inst/a1', 'inst/b1']);
  });

  it('refuses an invalid filter instead of listing every secret', async () => {
    await make('inst/x');
    await expect(listSecrets(user, { instance: 'Not Valid' })).rejects.toMatchObject({ status: 400 });
  });

  it('deletes one instance, counts what it may not delete and leaves other instances alone', async () => {
    await createSecret({ principal: otherUser, name: 'inst/own', value: 'Zq7!own-value', instance: 'lab-a' });
    await createSecret({ principal: user, name: 'inst/not-mine', value: 'Zq7!not-mine-value', instance: 'lab-a' });
    await make('inst/elsewhere', 'Zq7!elsewhere-value', { instance: 'lab-b' });
    permission.mockImplementation(async (p, perm) => p.role === 'admin' || perm === 'secrets.use');

    const result = await deleteSecretsByInstance('lab-a', otherUser);

    expect(result).toEqual({ instance: 'lab-a', deleted: 1, skipped: 1 });
    expect(JSON.stringify(result)).not.toContain('inst/not-mine');
    expect(db.secrets.map(r => r.name)).toEqual(['inst/not-mine', 'inst/elsewhere']);
    const entries = auditCalls(AuditActions.SECRET_DELETE);
    expect(entries).toHaveLength(1);
    expect(JSON.parse(entries[0].details ?? '{}')).toMatchObject({
      name: 'inst/own', deleted_as: 'creator', instance_id: 'lab-a', length: 'Zq7!own-value'.length,
    });
    expect(entries[0].details).not.toContain('Zq7!own-value');
  });

  it('deletes as a manager when the caller holds secrets.manage', async () => {
    await createSecret({ principal: otherUser, name: 'inst/managed', value: 'Zq7!managed-value', instance: 'lab-a' });
    const manager = token('operator', 'user-3', 'session');
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.manage');
    const result = await deleteSecretsByInstance('lab-a', manager);
    expect(result).toEqual({ instance: 'lab-a', deleted: 1, skipped: 0 });
    expect(auditCalls(AuditActions.SECRET_DELETE)[0].details).toContain('"deleted_as":"manager"');
    expect(db.secrets).toHaveLength(0);
  });

  it.each([undefined, null, ''])('refuses to delete every secret when the instance is %s', async value => {
    await make('inst/keep', 'Zq7!keep-value', { instance: 'lab-a' });
    await expect(deleteSecretsByInstance(value, user)).rejects.toMatchObject({ status: 400 });
    expect(db.secrets).toHaveLength(1);
  });

  it('carries instance_id in the create, use, use_denied, update and expire audit entries', async () => {
    await make('inst/audit', 'Zq7!audit-value', { instance: 'lab-a', serverId: 'srv-1', expiresInHours: 1 });
    expect(JSON.parse(auditCalls(AuditActions.SECRET_CREATE)[0].details ?? '{}').instance_id).toBe('lab-a');

    await resolveSecretRef('inst/audit', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user });
    expect(JSON.parse(auditCalls(AuditActions.SECRET_USE)[0].details ?? '{}').instance_id).toBe('lab-a');

    await resolveSecretRef('inst/audit', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: otherUser }).catch(() => undefined);
    expect(JSON.parse(auditCalls(AuditActions.SECRET_USE_DENIED)[0].details ?? '{}').instance_id).toBe('lab-a');

    await updateSecretExpiry('inst/audit', null, user);
    expect(JSON.parse(auditCalls(AuditActions.SECRET_UPDATE)[0].details ?? '{}').instance_id).toBe('lab-a');

    db.secrets[0].expires_at = sqlTime(Date.now() - 8 * 86_400_000);
    await listSecrets(user);
    expect(JSON.parse(auditCalls(AuditActions.SECRET_EXPIRE)[0].details ?? '{}').instance_id).toBe('lab-a');
    expect(auditCalls(AuditActions.SECRET_EXPIRE)[0].details).not.toContain('Zq7!audit-value');
  });

  it('leaves instance_id out of the audit details of an unlabelled secret', async () => {
    await make('inst/plain', 'Zq7!plain-value');
    expect(auditCalls(AuditActions.SECRET_CREATE)[0].details).not.toContain('instance_id');
  });
});

describe('group sharing', () => {
  const lab = { id: 'g-lab', name: 'test-lab' };
  const secret = (extra: Partial<Parameters<typeof createSecret>[0]> = {}) =>
    createSecret({ principal: user, name: 'group/one', value: 'Zq7!group-value', serverId: 'srv-1', useGroup: lab.name, ...extra });

  it('stores the group but keeps use_by creator, and reports use_by group with the group name', async () => {
    db.groups.push(lab);
    const meta = await secret();
    expect(db.secrets[0].use_by).toBe('creator');
    expect(db.secrets[0].use_group_id).toBe(lab.id);
    expect(meta.use_by).toBe('group');
    expect(meta.use_group).toEqual({ id: lab.id, name: lab.name });
    expect(JSON.stringify(meta)).not.toContain('Zq7!group-value');
    const entry = auditCalls(AuditActions.SECRET_CREATE)[0];
    expect(entry.details).toContain(`"use_group_id":"${lab.id}"`);
    expect(entry.details).not.toContain('Zq7!group-value');
  });

  it('lets a group member use it, and the creator too', async () => {
    db.groups.push(lab);
    await secret();
    db.userGroups.push({ user_id: 'user-2', group_id: lab.id });
    await expect(resolveSecretRef('group/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: otherUser }))
      .resolves.toMatchObject({ value: 'Zq7!group-value' });
    await expect(resolveSecretRef('group/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user }))
      .resolves.toMatchObject({ value: 'Zq7!group-value' });
  });

  it('lets an API key that is in the group use it', async () => {
    db.groups.push(lab);
    await secret();
    db.keyGroups.push({ api_key_id: 'key-1', group_id: lab.id });
    await expect(resolveSecretRef('group/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: apiKey }))
      .resolves.toMatchObject({ value: 'Zq7!group-value' });
  });

  it('refuses a non-member with reason group and audits it', async () => {
    db.groups.push(lab);
    await secret();
    const err = await resolveSecretRef('group/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: otherUser }).catch(e => e);
    expect(err).toMatchObject({ status: 403 });
    expect(err.message).toContain('group');
    expect(db.uses.at(-1)?.reason).toBe('group');
    expect(auditCalls(AuditActions.SECRET_USE_DENIED).at(-1)?.details).toContain('"reason":"group"');
    expect(err.message).not.toContain('Zq7!group-value');
  });

  it('refuses at once after membership is removed', async () => {
    db.groups.push(lab);
    await secret();
    db.userGroups.push({ user_id: 'user-2', group_id: lab.id });
    await expect(resolveSecretRef('group/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: otherUser })).resolves.toBeDefined();
    db.userGroups.length = 0;
    await expect(resolveSecretRef('group/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: otherUser }))
      .rejects.toMatchObject({ status: 403 });
    expect(db.uses.at(-1)?.reason).toBe('group');
  });

  it('falls back to creator-only when the group is gone', async () => {
    db.groups.push(lab);
    await secret();
    db.userGroups.push({ user_id: 'user-2', group_id: lab.id });
    db.groups.length = 0;
    await expect(resolveSecretRef('group/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: otherUser }))
      .rejects.toMatchObject({ status: 403 });
    await expect(resolveSecretRef('group/one', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user })).resolves.toBeDefined();
    const list = await listSecrets(user);
    expect(list[0].use_group).toEqual({ id: lab.id, name: null });
  });

  it('needs a server limit to share with a group', async () => {
    db.groups.push(lab);
    await expect(createSecret({ principal: user, name: 'group/global', useGroup: lab.name }))
      .rejects.toMatchObject({ status: 400 });
    await make('group/no-server', 'Zq7!no-server');
    await expect(setSecretGroupShare('group/no-server', lab.name, user)).rejects.toMatchObject({ status: 400 });
  });

  it('rejects an unknown group', async () => {
    await expect(createSecret({ principal: user, name: 'group/unknown', serverId: 'srv-1', useGroup: 'missing' }))
      .rejects.toMatchObject({ status: 400 });
    await make('group/unknown', 'Zq7!unknown', { serverId: 'srv-1' });
    await expect(setSecretGroupShare('group/unknown', 'missing', user)).rejects.toMatchObject({ status: 400 });
  });

  it('does not let an API key share with a group it does not belong to, but does when it belongs', async () => {
    db.groups.push(lab);
    await createSecret({ principal: apiKey, name: 'api/group', value: 'Zq7!api-group', serverId: 'srv-1' });
    await expect(setSecretGroupShare('api/group', lab.name, apiKey)).rejects.toMatchObject({ status: 403 });
    expect(db.secrets[0].use_group_id).toBeNull();

    db.keyGroups.push({ api_key_id: 'key-1', group_id: lab.id });
    const meta = await setSecretGroupShare('api/group', lab.name, apiKey);
    expect(meta.use_by).toBe('group');
    expect(meta.use_group).toEqual({ id: lab.id, name: lab.name });
    expect(db.secrets[0].use_group_id).toBe(lab.id);
    expect(JSON.stringify(meta)).not.toContain('Zq7!api-group');
  });

  it('lets a member user share and unshare a secret they created', async () => {
    db.groups.push(lab);
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    await createSecret({ principal: otherUser, name: 'member/share', value: 'Zq7!member', serverId: 'srv-1' });
    db.userGroups.push({ user_id: 'user-2', group_id: lab.id });
    const shared = await setSecretGroupShare('member/share', lab.name, otherUser);
    expect(shared.use_by).toBe('group');
    const auditEntry = auditCalls(AuditActions.SECRET_UPDATE)[0];
    expect(auditEntry.details).toContain(`"old_use_group_id":null`);
    expect(auditEntry.details).toContain(`"new_use_group_id":"${lab.id}"`);
    expect(auditEntry.details).toContain('"as":"creator"');
    expect(auditEntry.details).not.toContain('Zq7!member');

    const unshared = await setSecretGroupShare('member/share', null, otherUser);
    expect(unshared.use_by).toBe('creator');
    expect(unshared.use_group).toBeNull();
    expect(db.secrets[0].use_group_id).toBeNull();
  });

  it('refuses a non-member user without secrets.manage sharing with the group', async () => {
    db.groups.push(lab);
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    await createSecret({ principal: otherUser, name: 'member/no', value: 'Zq7!no-share', serverId: 'srv-1' });
    await expect(setSecretGroupShare('member/no', lab.name, otherUser)).rejects.toMatchObject({ status: 403 });
  });

  it('includes the group in the list and keeps the value out of it', async () => {
    db.groups.push(lab);
    await secret();
    const list = await listSecrets(user);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'group/one', use_by: 'group', use_group: { id: lab.id, name: lab.name } });
    expect(JSON.stringify(list)).not.toContain('Zq7!group-value');
  });
});

describe('my group sharing', () => {
  const lab = { id: 'g-lab', name: 'test-lab', description: 'Shared test lab' };
  const other = { id: 'g-other', name: 'other-lab' };
  const share = (extra: Partial<Parameters<typeof createSecret>[0]> = {}) =>
    createSecret({ principal: user, name: 'lab/one', value: 'Zq7!my-group-value', serverId: 'srv-1', useGroup: lab.name, ...extra });
  const joinLab = () => {
    if (!db.groups.some(g => g.id === lab.id)) db.groups.push(lab);
    db.userGroups.push({ user_id: 'user-1', group_id: lab.id });
  };

  it('shows a user only the groups it belongs to, with no grants or members', async () => {
    db.groups.push(lab, other);
    db.userGroups.push({ user_id: 'user-1', group_id: lab.id }, { user_id: 'user-2', group_id: other.id });
    const out = await listMyGroupSharing(user);
    expect(out.groups).toEqual([{ id: lab.id, name: lab.name, description: 'Shared test lab' }]);
    expect(Object.keys(out.groups[0]).sort()).toEqual(['description', 'id', 'name']);
    expect(JSON.stringify(out)).not.toContain('grants');
    expect(JSON.stringify(out)).not.toContain('members');
  });

  it('shows an API key only the groups the key belongs to', async () => {
    db.groups.push(lab, other);
    db.keyGroups.push({ api_key_id: 'key-1', group_id: lab.id });
    db.userGroups.push({ user_id: 'user-1', group_id: other.id });
    const out = await listMyGroupSharing(apiKey);
    expect(out.groups.map(g => g.id)).toEqual([lab.id]);
  });

  it('returns empty lists for a principal in no group', async () => {
    db.groups.push(lab);
    await expect(listMyGroupSharing(user)).resolves.toEqual({ groups: [], secrets: [] });
    await expect(listMyGroupSharing(apiKey)).resolves.toEqual({ groups: [], secrets: [] });
  });

  it('includes a group-shared secret the caller can use, with metadata only', async () => {
    joinLab();
    await share();
    const out = await listMyGroupSharing(user);
    expect(out.secrets).toHaveLength(1);
    const item = out.secrets[0];
    expect(item.name).toBe('lab/one');
    expect(item.use_by).toBe('group');
    expect(item.use_group).toEqual({ id: lab.id, name: lab.name });
    expect(item.available_via).toEqual({ id: lab.id, name: lab.name });
    expect(item.usable).toBe(true);
    expect(item.length).toBe('Zq7!my-group-value'.length);
    expect(JSON.stringify(out)).not.toContain('Zq7!my-group-value');
  });

  it('leaves out secrets shared with another group, creator-only ones and any_with_permission ones', async () => {
    joinLab();
    db.groups.push(other);
    await share();
    await share({ name: 'lab/other', useGroup: other.name });
    await share({ name: 'lab/private', useGroup: undefined });
    await share({ name: 'lab/any', useGroup: undefined, useBy: 'any_with_permission' });
    const out = await listMyGroupSharing(user);
    expect(out.secrets.map(s => s.name)).toEqual(['lab/one']);
  });

  it('leaves out expired and used-up secrets', async () => {
    joinLab();
    await share({ name: 'lab/live' });
    await share({ name: 'lab/expired', expiresInHours: 1 });
    await share({ name: 'lab/maxed', maxUses: 1 });
    db.secrets.find(r => r.name === 'lab/expired')!.expires_at = sqlTime(Date.now() - 1000);
    db.secrets.find(r => r.name === 'lab/maxed')!.use_count = 1;
    const out = await listMyGroupSharing(user);
    expect(out.secrets.map(s => s.name)).toEqual(['lab/live']);
  });

  it('leaves out a secret on a server where the caller lacks secrets.use', async () => {
    joinLab();
    await share({ name: 'lab/one', serverId: 'srv-2' });
    permission.mockImplementation(async (_p, perm, resource) => perm !== 'secrets.use' || resource !== 'srv-2');
    const out = await listMyGroupSharing(user);
    expect(out.groups).toHaveLength(1);
    expect(out.secrets).toEqual([]);
  });

  it('drops the secret as soon as the caller leaves the group', async () => {
    joinLab();
    await share();
    expect((await listMyGroupSharing(user)).secrets).toHaveLength(1);
    db.userGroups.length = 0;
    await expect(listMyGroupSharing(user)).resolves.toEqual({ groups: [], secrets: [] });
  });

  it('fails closed when the database errors', async () => {
    joinLab();
    await share();
    query.mockRejectedValueOnce(new Error('db down'));
    await expect(listMyGroupSharing(user)).resolves.toEqual({ groups: [], secrets: [] });
  });
});

describe('timestamp normalisation', () => {
  it('normalises SQLite and RFC 3339 forms to second-precision UTC, keeping null and unparseable values', () => {
    expect(isoTimestamp('2026-12-04 01:34:06')).toBe('2026-12-04T01:34:06Z');
    expect(isoTimestamp('2026-12-04T01:34:06Z')).toBe('2026-12-04T01:34:06Z');
    expect(isoTimestamp('2026-12-04T01:34:06.789Z')).toBe('2026-12-04T01:34:06Z');
    expect(isoTimestamp(null)).toBeNull();
    expect(isoTimestamp('not a date')).toBe('not a date');
  });
});

describe('expiry', () => {
  it('stores expires_at and audits it without the value', async () => {
    const before = Date.now();
    const meta = await createSecret({ principal: user, name: 'exp/one', value: 'Zq7!exp-value', expiresInHours: 2 });
    expect(meta.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const at = Date.parse(meta.expires_at!);
    expect(at).toBeGreaterThanOrEqual(before + 2 * 3_600_000 - 2_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 2 * 3_600_000 + 2_000);
    expect(db.secrets[0].expires_at).toBe(sqlTime(at));
    const entry = auditCalls(AuditActions.SECRET_CREATE)[0];
    const details = JSON.parse(entry.details ?? '{}');
    expect(details.expires_at).toBe(meta.expires_at);
    expect(details.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(entry.details).not.toContain('Zq7!exp-value');
  });

  it('refuses an expired secret at use but keeps and lists it during the grace period', async () => {
    await make('exp/grace', 'Zq7!grace-value', { expiresInHours: 1, serverId: 'srv-1' });
    const expiresAt = sqlTime(Date.now() - 24 * 3_600_000);
    db.secrets[0].expires_at = expiresAt;

    const list = await listSecrets(user);
    expect(list.map(s => s.name)).toEqual(['exp/grace']);
    expect(list[0].expired).toBe(true);
    const expiryMs = Date.parse(`${expiresAt.replace(' ', 'T')}Z`);
    expect(list[0].expires_at).toBe(isoTime(expiryMs));
    expect(list[0].purge_at).toBe(isoTime(expiryMs + 7 * 86_400_000));
    expect(db.secrets).toHaveLength(1);
    expect(auditCalls(AuditActions.SECRET_EXPIRE)).toHaveLength(0);

    const err = await resolveSecretRef('exp/grace', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user }).catch(e => e);
    expect(err).toMatchObject({ status: 403 });
    expect(err.message).toContain('expired');
    expect(db.uses.at(-1)?.reason).toBe('expired');
    expect(db.secrets).toHaveLength(1);
  });

  it('purges a secret past the grace period once and audits grace_days', async () => {
    await make('exp/live', 'Zq7!live-value', { expiresInHours: 2 });
    await make('exp/dead', 'Zq7!dead-value', { expiresInHours: 1, serverId: 'srv-1' });
    const expiresMs = Date.now() - 8 * 86_400_000;
    const expiresAt = sqlTime(expiresMs);
    db.secrets.find(r => r.name === 'exp/dead')!.expires_at = expiresAt;

    const list = await listSecrets(user);
    expect(list.map(s => s.name)).toEqual(['exp/live']);
    expect(db.secrets.some(r => r.name === 'exp/dead')).toBe(false);
    expect(db.secrets.find(r => r.name === 'exp/live')).toBeDefined();

    const entries = auditCalls(AuditActions.SECRET_EXPIRE);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: 'secret.expire', serverId: 'srv-1', status: 'success' });
    expect(entries[0].userId).toBeUndefined();
    expect(entries[0].details).toContain('"name":"exp/dead"');
    expect(entries[0].details).toContain(`"length":${'Zq7!dead-value'.length}`);
    expect(entries[0].details).toContain(`"expires_at":"${isoTime(expiresMs)}"`);
    expect(entries[0].details).toContain('"created_by":{"type":"user","id":"user-1","name":"user-1"}');
    expect(entries[0].details).toContain('"grace_days":7');
    expect(entries[0].details).not.toContain('Zq7!dead-value');

    await listSecrets(user);
    expect(auditCalls(AuditActions.SECRET_EXPIRE)).toHaveLength(1);
  });

  it('does not double-audit a purged secret when two listings race', async () => {
    await make('exp/race', 'Zq7!race-value', { expiresInHours: 1 });
    db.secrets[0].expires_at = sqlTime(Date.now() - 8 * 86_400_000);

    await Promise.all([listSecrets(user), listSecrets(user)]);
    expect(db.secrets).toHaveLength(0);
    expect(auditCalls(AuditActions.SECRET_EXPIRE)).toHaveLength(1);
  });

  it('lets the creator extend, remove and restore an expiry with secrets.use', async () => {
    const value = 'Zq7!update-value';
    await make('exp/update', value, { expiresInHours: 1, serverId: 'srv-1' });
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    db.secrets[0].expires_at = '2026-12-04 01:34:06';

    const extended = await updateSecretExpiry('exp/update', 24, user);
    expect(extended.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(extended.expired).toBe(false);
    const created = auditCalls(AuditActions.SECRET_UPDATE)[0];
    const details = JSON.parse(created.details ?? '{}');
    expect(details.old_expires_at).toBe('2026-12-04T01:34:06Z');
    expect(details.new_expires_at).toBe(extended.expires_at);
    expect(details.new_expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(details.as).toBe('creator');
    expect(created.details).not.toContain(value);

    const removed = await updateSecretExpiry('exp/update', null, user);
    expect(removed.expires_at).toBeNull();
    expect(removed.expired).toBe(false);

    db.secrets[0].expires_at = sqlTime(Date.now() - 24 * 3_600_000);
    const restored = await updateSecretExpiry('exp/update', 2, user);
    expect(restored.expired).toBe(false);
    const resolved = await resolveSecretRef('exp/update', { sink: 'display.type', serverId: 'srv-1', target: 'vm-1', principal: user });
    expect(resolved.value).toBe(value);
    expect(auditCalls(AuditActions.SECRET_UPDATE)).toHaveLength(3);
    expect(auditCalls(AuditActions.SECRET_UPDATE).every(e => !String(e.details).includes(value))).toBe(true);
  });

  it('keeps null old and new expiry values null in secret.update audit', async () => {
    await make('exp/null', 'Zq7!null-value');
    const updated = await updateSecretExpiry('exp/null', null, user);
    expect(updated.expires_at).toBeNull();
    const details = JSON.parse(auditCalls(AuditActions.SECRET_UPDATE)[0].details ?? '{}');
    expect(details.old_expires_at).toBeNull();
    expect(details.new_expires_at).toBeNull();
  });

  it('refuses an expiry update by a non-creator without secrets.manage', async () => {
    await make('exp/other', 'Zq7!other-value', { serverId: 'srv-1' });
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.use');
    await expect(updateSecretExpiry('exp/other', 24, otherUser)).rejects.toMatchObject({ status: 403 });
    expect(auditCalls(AuditActions.SECRET_UPDATE)).toHaveLength(0);
  });

  it('lets a manager change anyone\'s expiry and audits the manager role', async () => {
    await make('exp/manager', 'Zq7!manager-value', { serverId: 'srv-1' });
    const manager = token('operator', 'user-3', 'session');
    permission.mockImplementation(async (_p, perm) => perm === 'secrets.manage');
    const meta = await updateSecretExpiry('exp/manager', 24, manager);
    expect(meta.expires_at).toBeTruthy();
    expect(auditCalls(AuditActions.SECRET_UPDATE)[0].details).toContain('"as":"manager"');
  });

  it.each([0, -1, 8761, 1.5, 'x', undefined])('rejects update expires_in_hours=%s', async value => {
    await make('exp/bad-update');
    await expect(updateSecretExpiry('exp/bad-update', value, user)).rejects.toMatchObject({ status: 400 });
  });

  it('reveals an expired secret during the grace period to a manager user and audits expired:true', async () => {
    const value = 'Zq7!grace-reveal';
    await make('reveal/grace', value, { serverId: 'srv-1' });
    db.secrets[0].expires_at = sqlTime(Date.now() - 24 * 3_600_000);
    const out = await revealSecret('reveal/grace', user);
    expect(out.value).toBe(value);
    const entry = auditCalls(AuditActions.SECRET_REVEAL)[0];
    expect(entry.details).toContain('"expired":true');
    expect(entry.details).not.toContain(value);
    await expect(revealSecret('reveal/grace', apiKey)).rejects.toMatchObject({ status: 403 });
  });
});

describe('error messages', () => {
  it('never contains the value when a use is refused', async () => {
    const value = 'Zq7!never-echo-this';
    await make('echo/one', value, { serverId: 'srv-1' });
    const err = await resolveSecretRef('echo/one', { sink: 'display.type', serverId: 'srv-2', target: 'vm-2', principal: user }).catch(e => e);
    expect(err).toBeInstanceOf(SecretError);
    expect(err.message).not.toContain(value);
    expect(JSON.stringify(err)).not.toContain(value);
  });
});
