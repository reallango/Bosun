/**
 * Backup coverage and fidelity.
 *
 * These tests run the real migrations and the real export/import code against an
 * in-memory SQLite database (`node:sqlite`) behind a mocked rqlite client, so the
 * schema, the redaction and the restore path are exercised as they ship.
 */
import { createRequire } from 'module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const sqlite = (() => {
  try { return require('node:sqlite') as { DatabaseSync: new (path: string) => any }; } catch { return null; }
})();
const DatabaseSync = sqlite?.DatabaseSync;
const describeIfSqlite = DatabaseSync ? describe : describe.skip;

// Shared by the rqlite mock and the tests: the database the fake client talks to.
const state = vi.hoisted(() => ({ db: null as any, DatabaseSync: null as any }));

vi.mock('./rqlite-client', () => {
  const runQuery = (sql: string, params: unknown[] = []) => {
    const stmt = state.db.prepare(sql);
    const rows = stmt.all(...params);
    const columns: string[] = rows.length
      ? Object.keys(rows[0])
      : (typeof stmt.columns === 'function' ? stmt.columns().map((c: any) => String(c.name)) : []);
    return { columns, types: [], values: rows.map((r: Record<string, unknown>) => columns.map(c => r[c] ?? null)) };
  };
  const literal = (v: unknown) => (v === null || v === undefined ? 'NULL'
    : typeof v === 'number' || typeof v === 'bigint' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
  // rqlite /db/backup: the whole database as a SQL dump, which load() above puts back. The restore path takes one
  // before it writes and refuses an empty one.
  const dumpSql = () => {
    const lines = ['BEGIN TRANSACTION;'];
    const tables = state.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    for (const table of tables) {
      lines.push(`DROP TABLE IF EXISTS ${table.name};`, `${table.sql};`);
      for (const row of state.db.prepare(`SELECT * FROM "${table.name}"`).all()) {
        const cols = Object.keys(row);
        lines.push(`INSERT INTO ${table.name} (${cols.join(', ')}) VALUES (${cols.map((c: string) => literal(row[c])).join(', ')});`);
      }
    }
    for (const index of state.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all()) {
      lines.push(`${index.sql};`);
    }
    lines.push('COMMIT;');
    return lines.join('\n');
  };
  const runOne = (sql: string, params: unknown[] = []) => {
    const result = state.db.prepare(sql).run(...params);
    return { last_insert_id: String(result.lastInsertRowid ?? 0), rows_affected: Number(result.changes ?? 0) };
  };
  return {
    rqlite: {
      query: async (sql: string, params: unknown[] = []) => runQuery(sql, params),
      execute: async (sql: string, params: unknown[] = []) => runOne(sql, params),
      executeBatch: async (statements: { sql: string; params?: unknown[] }[], opts?: { transaction?: boolean }) => {
        if (opts?.transaction) state.db.exec('BEGIN');
        try {
          for (const s of statements) runOne(s.sql, s.params ?? []);
          if (opts?.transaction) state.db.exec('COMMIT');
        } catch (err) {
          if (opts?.transaction) { try { state.db.exec('ROLLBACK'); } catch { /* ignore */ } }
          throw err;
        }
        return [];
      },
      load: async (text: string) => {
        state.db = new state.DatabaseSync(':memory:');
        state.db.exec('PRAGMA foreign_keys = OFF');
        state.db.exec(text);
      },
      backup: async () => new TextEncoder().encode(dumpSql()),
    },
    rowsToObjects: (result: { columns: string[]; values: unknown[][] }) => {
      if (!result.values?.length) return [];
      return result.values.map(row => Object.fromEntries(result.columns.map((col, i) => [col, row[i]])));
    },
  };
});

vi.mock('@/lib/auth/user-status', () => ({ invalidateUserStatus: vi.fn() }));
vi.mock('@/lib/auth/api-key-auth', () => ({ invalidateApiKeyCache: vi.fn() }));
vi.mock('@/lib/permissions/store', () => ({ invalidatePermissionCache: vi.fn() }));
// The app_config writers and the export both encrypt with the host master key; pin it so a ciphertext made by a writer
// is recognised by the redacted export.
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'test-master-key-for-backup' }));

import {
  BACKUP_TABLES,
  EXCLUDED_TABLES,
  LARGE_TABLES,
  exportDatabase,
  importDatabase,
  type BackupDocument,
} from './backup';
import { runMigrations } from './migrations';
import { encrypt } from '@/lib/crypto/keys';

const REDACTED = '__REDACTED__';

function freshDb(): any {
  state.DatabaseSync = DatabaseSync;
  state.db = new DatabaseSync!(':memory:');
  state.db.exec('PRAGMA foreign_keys = OFF');
  return state.db;
}

function insert(table: string, row: Record<string, unknown>): void {
  const columns = Object.keys(row);
  state.db
    .prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...columns.map(c => row[c] ?? null));
}

function upsert(table: string, row: Record<string, unknown>): void {
  const columns = Object.keys(row);
  state.db
    .prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...columns.map(c => row[c] ?? null));
}

function get(table: string, where: string, ...params: unknown[]): Record<string, unknown> | undefined {
  return state.db.prepare(`SELECT * FROM ${table} WHERE ${where}`).get(...params);
}

function all(table: string): Record<string, unknown>[] {
  return state.db.prepare(`SELECT * FROM ${table}`).all();
}

/** Rows that hold user data or configuration used by the round-trip tests. */
function seed(): void {
  insert('users', {
    id: 'u1', username: 'ada', password_hash: 'scrypt:real:hash', totp_secret: 'enc:totp-seed',
    mfa_backup_codes: '["hashed-code"]',
  });
  insert('users', { id: 'u2', username: 'grace', password_hash: 'scrypt:other:hash' });
  insert('servers', { id: 's1', name: 'host-one', hostname: 'one.test', ssh_user: 'root' });
  insert('secrets', {
    id: 'sec1', name: 'db-password', value_enc: 'enc:secret-value', created_by: '{"type":"user","id":"u1"}',
  });
  insert('oidc_identities', {
    id: 'oi1', user_id: 'u1', issuer: 'https://idp.example', subject: 'subject-1', email_at_link_time: 'ada@example.com',
  });
  insert('widget_repositories', {
    id: 'repo1', name: 'Mine', repo: 'me/widgets', created_at: '2026-01-01T00:00:00Z',
    token_enc: encrypt('repo-access-token-plaintext', 'test-master-key-for-backup'),
  });
  insert('widget_credentials', {
    id: 'wc1', package_id: 'pkg-1', kind: 'git', name: 'repo-token', secrets_enc: '{"token":"enc:credential"}',
  });
  insert('os_packages', {
    id: 'op1', name: 'linux-tools', version: '1.2.3', source: 'bundled', manifest: '{"id":"op1"}',
  });
  insert('sessions', { id: 'sess1', user_id: 'u1', token_hash: 'hash:session-token', expires_at: '2030-01-01T00:00:00Z' });
  insert('notification_channels', {
    id: 'nc1', name: 'hooks', type: 'webhook', config: '{"url":"https://hooks.example/x","token":"channel-token"}',
  });
  insert('display_sessions', {
    id: 'ds1', user_id: 'u1', server_id: 's1', vm_id: 'vm1', host: 'vm.test', port: 5900,
    password_enc: 'enc:vnc-password', permission: 'display.type', created_at: '2026-01-01T00:00:00Z',
    expires_at: '2030-01-01T00:00:00Z',
  });
  insert('package_jobs', {
    id: 'pj1', package_id: 'pkg-1', widget_type: 'files', action_id: 'copy', server_id: 's1',
    started_at: 1, updated_at: 2, origin_enc: 'enc:job-origin',
  });
  upsert('app_config', { key: 'smtp.password_enc', value: 'enc:smtp-password' });
  upsert('app_config', { key: 'oidc.client_secret_enc', value: 'enc:oidc-secret' });
  upsert('app_config', { key: 'app.theme', value: 'dark' });
}

describeIfSqlite('backup table coverage', () => {
  it('classifies every schema table in BACKUP_TABLES or EXCLUDED_TABLES', async () => {
    // Build the schema the way the runner does: a migration's data step can drop or rebuild a table
    // (V26 moves the old container_gates into a data step when an old dump is restored), so running only
    // migration.statements would leave tables the real schema no longer has.
    freshDb();
    await runMigrations();
    const schemaTables: string[] = state.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map((row: any) => String(row.name));

    const backedUp = new Set(BACKUP_TABLES);
    const excluded = new Set(EXCLUDED_TABLES.map(e => e.table));
    const forgotten = schemaTables.filter(t => !backedUp.has(t) && !excluded.has(t));
    expect(forgotten).toEqual([]);

    // A table must be in exactly one list, and every exclusion needs a reason.
    expect(Array.from(backedUp).filter(t => excluded.has(t))).toEqual([]);
    expect(new Set(EXCLUDED_TABLES.map(e => e.table)).size).toBe(EXCLUDED_TABLES.length);
    for (const entry of EXCLUDED_TABLES) expect(entry.reason.trim().length).toBeGreaterThan(10);

    // Every table from the data-loss report is now either backed up or explicitly excluded with a reason
    // (container_gates was rebuilt into reachability_gates).
    for (const table of [
      'secrets', 'secret_uses', 'secret_standing_grants', 'oidc_identities', 'os_packages', 'os_package_history',
      'widget_credentials', 'widget_repositories', 'widget_package_history', 'reachability_gates', 'transfers',
      'owned_objects',
    ]) {
      expect(backedUp.has(table), `${table} must be backed up`).toBe(true);
    }
    // Purely transient/cache tables and short-lived credentials are deliberately excluded, never forgotten.
    for (const table of [
      'screen_dataset_cache', 'registry_budget', 'registry_digests',
      'password_resets', 'mfa_challenges', 'display_sessions', 'package_jobs',
    ]) {
      expect(excluded.has(table), `${table} must be explicitly excluded`).toBe(true);
    }

    // Large tables are a subset of the backed-up tables.
    expect(LARGE_TABLES.filter(t => !backedUp.has(t))).toEqual([]);
  });
});

describeIfSqlite('JSON backup round trip', () => {
  beforeEach(async () => {
    freshDb();
    await runMigrations();
    seed();
  });

  it('restores secrets, identity links, widget credentials and OS packages with their values', async () => {
    const exported = await exportDatabase({ format: 'json', includeSecrets: true });
    const doc = exported.body as BackupDocument;
    expect(doc.tables.secrets[0].value_enc).toBe('enc:secret-value');
    expect(doc.tables.widget_credentials[0].secrets_enc).toBe('{"token":"enc:credential"}');

    freshDb();
    await runMigrations();
    const result = await importDatabase(new TextEncoder().encode(JSON.stringify(doc)), { replace: true });
    expect(result.warnings).toEqual([]);

    expect(get('secrets', 'id = ?', 'sec1')?.value_enc).toBe('enc:secret-value');
    expect(get('oidc_identities', 'id = ?', 'oi1')?.subject).toBe('subject-1');
    expect(get('widget_credentials', 'id = ?', 'wc1')?.secrets_enc).toBe('{"token":"enc:credential"}');
    expect(get('os_packages', 'id = ?', 'op1')?.version).toBe('1.2.3');
    expect(get('users', 'id = ?', 'u1')?.password_hash).toBe('scrypt:real:hash');
  });

  it('still restores an older JSON backup and ignores tables this build no longer has', async () => {
    // A backup from an earlier schema: `container_gates` was rebuilt into reachability_gates, so it is not in
    // BACKUP_TABLES any more and must simply be ignored rather than fail the restore.
    const old = {
      meta: { format: 'json', formatVersion: 1, schemaVersion: '39', includesSecrets: true },
      tables: {
        secrets: [{ id: 'sec-old', name: 'old-secret', value_enc: 'enc:old-value', created_by: 'u1' }],
        container_gates: [{ id: 'cg1', resource_name: 'svc' }],
      },
    } as unknown as BackupDocument;

    const result = await importDatabase(new TextEncoder().encode(JSON.stringify(old)), { replace: true });
    expect(result.schemaVersion).toBe('39');
    expect(get('secrets', 'id = ?', 'sec-old')?.value_enc).toBe('enc:old-value');
  });

  it('restores the same tables from an SQL dump', async () => {
    const exported = await exportDatabase({ format: 'sql' });
    expect(typeof exported.body).toBe('string');

    const result = await importDatabase(new TextEncoder().encode(exported.body as string), { replace: true });
    expect(result.format).toBe('sql');

    expect(get('secrets', 'id = ?', 'sec1')?.value_enc).toBe('enc:secret-value');
    expect(get('oidc_identities', 'id = ?', 'oi1')?.issuer).toBe('https://idp.example');
    expect(get('widget_credentials', 'id = ?', 'wc1')?.secrets_enc).toBe('{"token":"enc:credential"}');
    expect(get('os_packages', 'id = ?', 'op1')?.manifest).toBe('{"id":"op1"}');
    expect(all('secret_uses')).toEqual([]);
  });
});

describeIfSqlite('redacted JSON export', () => {
  beforeEach(async () => {
    freshDb();
    await runMigrations();
    seed();
  });

  it('never contains a secret value', async () => {
    const exported = await exportDatabase({ format: 'json', includeSecrets: false });
    const doc = exported.body as BackupDocument;
    const text = JSON.stringify(doc);

    for (const secret of [
      'enc:secret-value', 'enc:credential', 'scrypt:real:hash', 'scrypt:other:hash', 'enc:totp-seed',
      'hash:session-token', 'channel-token', 'enc:vnc-password', 'enc:job-origin', 'enc:smtp-password',
      'enc:oidc-secret', 'hashed-code', 'repo-access-token-plaintext',
    ]) {
      expect(text, `${secret} must not be exported`).not.toContain(secret);
    }

    expect(doc.tables.secrets[0].value_enc).toBe(REDACTED);
    expect(doc.tables.sessions[0].token_hash).toBe(REDACTED);
    expect(doc.tables.widget_credentials[0].secrets_enc).toBe(REDACTED);
    // A repository keeps its name, repo and folder, but its access token is withheld.
    const repo = doc.tables.widget_repositories.find(r => r.id === 'repo1')!;
    expect(repo.token_enc).toBe(REDACTED);
    expect(repo.repo).toBe('me/widgets');
    expect(doc.tables.notification_channels[0].config).toBe(REDACTED);
    // Short-lived credentials and live state are not in a backup at all.
    expect(doc.tables.display_sessions).toBeUndefined();
    expect(doc.tables.package_jobs).toBeUndefined();
    expect(doc.tables.password_resets).toBeUndefined();
    expect(doc.tables.mfa_challenges).toBeUndefined();
    const smtp = doc.tables.app_config.find(r => r.key === 'smtp.password_enc');
    expect(smtp?.value).toBe(REDACTED);
    // A non-secret config value survives.
    expect(doc.tables.app_config.find(r => r.key === 'app.theme')?.value).toBe('dark');
  });
});

describeIfSqlite('redacted replace-import keeps existing credentials', () => {
  beforeEach(async () => {
    freshDb();
    await runMigrations();
    seed();
  });

  it('does not delete users, secrets or config that the backup withheld', async () => {
    const source = await exportDatabase({ format: 'json', includeSecrets: false });
    const doc = source.body as BackupDocument;

    // A second, populated install that already holds real credentials.
    freshDb();
    await runMigrations();
    insert('users', { id: 'u1', username: 'ada', password_hash: 'TARGET:hash' });
    insert('servers', { id: 's-old', name: 'old-host', hostname: 'old.test', ssh_user: 'root' });
    insert('secrets', { id: 'sec1', name: 'db-password', value_enc: 'TARGET:secret', created_by: 'u1' });
    upsert('app_config', { key: 'smtp.password_enc', value: 'TARGET:smtp' });
    upsert('app_config', { key: 'custom.target_only', value: 'keep-me' });

    const result = await importDatabase(new TextEncoder().encode(JSON.stringify(doc)), { replace: true });

    // Redacted rows are skipped, and their tables are not emptied.
    expect(get('users', 'id = ?', 'u1')?.password_hash).toBe('TARGET:hash');
    expect(get('secrets', 'id = ?', 'sec1')?.value_enc).toBe('TARGET:secret');
    expect(get('app_config', 'key = ?', 'smtp.password_enc')?.value).toBe('TARGET:smtp');
    // The backup had app_config rows but some were redacted, so its other rows merge instead of replacing:
    // a target-only key is kept and a row the backup does hold is applied.
    expect(get('app_config', 'key = ?', 'custom.target_only')?.value).toBe('keep-me');
    expect(get('app_config', 'key = ?', 'app.theme')?.value).toBe('dark');
    expect(result.warnings.some(w => /app_config: skipped .* kept the existing rows/.test(w))).toBe(true);

    // A table without redacted rows is still replaced: the server that was not in the backup is gone.
    expect(get('servers', 'id = ?', 's-old')).toBeUndefined();
    expect(get('servers', 'id = ?', 's1')?.name).toBe('host-one');
  });
});

const TEST_MASTER_KEY = 'test-master-key-for-backup';

describeIfSqlite('app_config credentials in a redacted export', () => {
  beforeEach(async () => {
    freshDb();
    await runMigrations();
  });

  it('redacts every ciphertext a writer stores, even under a key it does not know', async () => {
    const { setPackageSecret } = await import('@/lib/widgets/package-secrets');
    const { saveConnection } = await import('@/lib/portainer/client');
    const { setConfig } = await import('@/lib/db/migrations');
    const { encrypt } = await import('@/lib/crypto/keys');

    // Every encrypt() writer that stores into app_config:
    //   widgets/package-secrets.ts -> pkgsecret.<package>.<id>
    //   portainer/client.ts        -> portainer.<serverId>.key
    //   cluster/control.ts         -> cluster.join_token.<id> = {"s": <encrypted>, "exp": ...}
    //   api/settings/{smtp,oidc,notifications} -> *_enc through setConfig(key, encrypt(value, getMasterKey()))
    await setPackageSecret('demo-pkg', 'token', 'package-token-plaintext');
    await saveConnection('srv-1', { url: 'https://portainer.example', insecure: false, endpointId: null }, 'portainer-key-plaintext');
    const settings: [string, string][] = [
      ['smtp.password_enc', 'smtp-plaintext'],
      ['oidc.client_secret_enc', 'oidc-plaintext'],
      ['notifications.ntfy.token_enc', 'ntfy-token-plaintext'],
      ['notifications.ntfy.password_enc', 'ntfy-password-plaintext'],
    ];
    for (const [key, value] of settings) await setConfig(key, encrypt(value, TEST_MASTER_KEY));
    await setConfig('cluster.join_token.t1', JSON.stringify({ s: encrypt('join-plaintext', TEST_MASTER_KEY), exp: Date.now() + 1000 }));
    // Keys this build does not list: only the successful decrypt may mark them secret, directly or inside JSON.
    await setConfig('thirdparty.setting', encrypt('unknown-key-plaintext', TEST_MASTER_KEY));
    await setConfig('thirdparty.blob', JSON.stringify({ wrapped: encrypt('nested-plaintext', TEST_MASTER_KEY) }));

    const stored = (key: string) => String(get('app_config', 'key = ?', key)?.value);
    const ciphertexts = [
      stored('pkgsecret.demo-pkg.token'),
      stored('portainer.srv-1.key'),
      ...settings.map(([key]) => stored(key)),
      JSON.parse(stored('cluster.join_token.t1')).s as string,
      stored('thirdparty.setting'),
      JSON.parse(stored('thirdparty.blob')).wrapped as string,
    ];
    for (const ciphertext of ciphertexts) expect(ciphertext.length).toBeGreaterThanOrEqual(44);

    const exported = await exportDatabase({ format: 'json', includeSecrets: false });
    const text = JSON.stringify(exported.body);
    for (const ciphertext of ciphertexts) expect(text, `${ciphertext} must be redacted`).not.toContain(ciphertext);
    for (const plaintext of [
      'package-token-plaintext', 'portainer-key-plaintext', 'smtp-plaintext', 'oidc-plaintext',
      'ntfy-token-plaintext', 'ntfy-password-plaintext', 'join-plaintext', 'unknown-key-plaintext', 'nested-plaintext',
    ]) {
      expect(text, `${plaintext} must not be exported`).not.toContain(plaintext);
    }

    const doc = exported.body as BackupDocument;
    for (const key of [
      'pkgsecret.demo-pkg.token', 'portainer.srv-1.key', 'cluster.join_token.t1',
      'thirdparty.setting', 'thirdparty.blob', ...settings.map(([k]) => k),
    ]) {
      expect(doc.tables.app_config.find(r => r.key === key)?.value, `${key} must be redacted`).toBe(REDACTED);
    }
  });
});

describeIfSqlite('widget repository access tokens in a backup', () => {
  beforeEach(async () => {
    freshDb();
    await runMigrations();
    seed();
  });

  const ciphertext = () => String(get('widget_repositories', 'id = ?', 'repo1')?.token_enc);

  it('is ciphertext only when secrets are explicitly included', async () => {
    const plain = await exportDatabase({ format: 'json', includeSecrets: false });
    expect((plain.body as BackupDocument).tables.widget_repositories.find(r => r.id === 'repo1')?.token_enc).toBe(REDACTED);

    const withSecrets = await exportDatabase({ format: 'json', includeSecrets: true });
    expect((withSecrets.body as BackupDocument).tables.widget_repositories.find(r => r.id === 'repo1')?.token_enc).toBe(ciphertext());
  });

  it('restores the token from an export that includes secrets', async () => {
    const exported = await exportDatabase({ format: 'json', includeSecrets: true });
    freshDb();
    await runMigrations();
    await importDatabase(new TextEncoder().encode(JSON.stringify(exported.body)), { replace: true });
    expect(get('widget_repositories', 'id = ?', 'repo1')?.token_enc).toBe(ciphertext());
  });

  it('keeps an existing token when a redacted export is imported, and still restores the list', async () => {
    const source = await exportDatabase({ format: 'json', includeSecrets: false });
    freshDb();
    await runMigrations();
    insert('widget_repositories', {
      id: 'repo1', name: 'Old name', repo: 'me/widgets', path: 'old', created_at: '2025-01-01T00:00:00Z',
      token_enc: 'TARGET:existing-token',
    });

    const result = await importDatabase(new TextEncoder().encode(JSON.stringify(source.body)), { replace: true });

    const row = get('widget_repositories', 'id = ?', 'repo1')!;
    // The row is applied, the withheld column is not: the existing token survives rather than being replaced by a
    // placeholder, and the repository list is not emptied by the replace.
    expect(row.name).toBe('Mine');
    expect(row.token_enc).toBe('TARGET:existing-token');
    expect(all('widget_repositories').map(r => r.id).sort()).toEqual(['bosun', 'repo1']);
    expect(result.warnings.some(w => /widget_repositories: imported without its redacted secret column/.test(w))).toBe(true);
    expect(JSON.stringify(result.warnings)).not.toContain('__REDACTED__');
  });

  it('does not wipe a target token even when the redacted export\'s repository had none', async () => {
    state.db.prepare("UPDATE widget_repositories SET token_enc = NULL WHERE id = 'repo1'").run();
    const source = await exportDatabase({ format: 'json', includeSecrets: false });
    freshDb();
    await runMigrations();
    insert('widget_repositories', {
      id: 'repo1', name: 'Target name', repo: 'me/widgets', path: 'old', created_at: '2025-01-01T00:00:00Z',
      token_enc: 'TARGET:existing-token',
    });
    insert('widget_repositories', {
      id: 'repo2', name: 'Only here', repo: 'other/widgets', created_at: '2025-01-01T00:00:00Z',
    });

    const result = await importDatabase(new TextEncoder().encode(JSON.stringify(source.body)), { replace: true });

    expect(get('widget_repositories', 'id = ?', 'repo1')?.name).toBe('Mine');
    expect(get('widget_repositories', 'id = ?', 'repo1')?.token_enc).toBe('TARGET:existing-token');
    expect(get('widget_repositories', 'id = ?', 'repo2')?.name).toBe('Only here');
    expect(result.warnings.some(w => /widget_repositories: imported without its redacted secret column/.test(w))).toBe(true);
  });

  it('imports a redacted repository without a token into an empty install', async () => {
    const source = await exportDatabase({ format: 'json', includeSecrets: false });
    freshDb();
    await runMigrations();
    await importDatabase(new TextEncoder().encode(JSON.stringify(source.body)), { replace: true });
    const row = get('widget_repositories', 'id = ?', 'repo1')!;
    expect(row.name).toBe('Mine');
    expect(row.token_enc).toBeNull();
  });

  it('restores an older dump that has no token column, keeping an existing token', async () => {
    upsert('widget_repositories', {
      id: 'repo1', name: 'Old name', repo: 'me/widgets', path: 'old', created_at: '2025-01-01T00:00:00Z',
      token_enc: 'TARGET:existing-token',
    });
    const older = {
      meta: { format: 'json', formatVersion: 1, schemaVersion: '48', includesSecrets: true },
      tables: {
        widget_repositories: [
          { id: 'repo1', name: 'From the dump', repo: 'me/widgets', path: 'widgets', stable_ref: 'main', dev_ref: 'dev', created_at: '2026-02-02T00:00:00Z' },
        ],
      },
    } as unknown as BackupDocument;
    await importDatabase(new TextEncoder().encode(JSON.stringify(older)), { replace: true });
    const row = get('widget_repositories', 'id = ?', 'repo1')!;
    expect(row.name).toBe('From the dump');
    // The dump predates the column: it describes no token, so the existing one is kept rather than cleared.
    expect(row.token_enc).toBe('TARGET:existing-token');
  });
});

describeIfSqlite('a placeholder in any column marks a row redacted', () => {
  beforeEach(async () => {
    freshDb();
    await runMigrations();
  });

  it('never writes the placeholder over a real value', async () => {
    insert('servers', { id: 's1', name: 'real-name', hostname: 'real.test', ssh_user: 'root' });
    const doc = {
      meta: { format: 'json', formatVersion: 1, schemaVersion: '48', includesSecrets: true },
      tables: {
        // `servers` has no column in this build's redaction list; another build may still have written the placeholder
        // into an ordinary column. Any column at the placeholder must make the row untouchable.
        servers: [{ id: 's1', name: REDACTED, hostname: 'backup.test', ssh_user: 'root' }],
      },
    } as unknown as BackupDocument;

    const result = await importDatabase(new TextEncoder().encode(JSON.stringify(doc)), { replace: true });

    expect(get('servers', 'id = ?', 's1')?.name).toBe('real-name');
    expect(get('servers', 'id = ?', 's1')?.hostname).toBe('real.test');
    expect(result.warnings.some(w => /servers: skipped 1 row\(s\) with redacted secrets/.test(w))).toBe(true);
  });
});

describeIfSqlite('restoring a file that lacks tables', () => {
  beforeEach(async () => {
    freshDb();
    await runMigrations();
    seed();
  });

  it('names the tables a JSON backup does not contain', async () => {
    const exported = await exportDatabase({ format: 'json', includeSecrets: true });
    const doc = exported.body as BackupDocument;
    delete doc.tables.secrets;

    freshDb();
    await runMigrations();
    const result = await importDatabase(new TextEncoder().encode(JSON.stringify(doc)), { replace: true });

    const warning = result.warnings.find(w => /does not contain 1 table\(s\) \(secrets\)/.test(w));
    expect(warning).toBeTruthy();
    expect(warning).toMatch(/those tables were left as they were/);
    expect(warning).toMatch(/table selection|large tables/);
  });

  it('names the tables a SQL dump does not contain', async () => {
    // A dump from a build that did not back up secrets: drop the table from the source before exporting.
    state.db.exec('DROP TABLE secrets');
    const dump = String((await exportDatabase({ format: 'sql' })).body);
    expect(dump).not.toMatch(/DROP TABLE IF EXISTS secrets;/);

    freshDb();
    await runMigrations();
    const result = await importDatabase(new TextEncoder().encode(dump), { replace: true });

    const warning = result.warnings.find(w => /does not contain 1 table\(s\) \(secrets\)/.test(w));
    expect(warning).toBeTruthy();
    expect(warning).toMatch(/those tables were left as they were/);
  });
});
