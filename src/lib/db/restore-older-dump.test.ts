/**
 * A SQL dump holds only the tables the build that made it backed up, and it restores the schema_migrations rows of
 * that time. Everything else - secrets, display sessions, package jobs, the gate tables - stays at the current shape,
 * so every migration after the dump's version runs again against tables that already have its work. That used to fail
 * on "duplicate column name: use_group_id" and every later start with it.
 *
 * `node:sqlite` (built into Node 22.5+) stands in for rqlite: the client is mocked with a thin adapter so the real
 * runner, dump builder and restore path all run. On an older Node the executed checks are skipped.
 */
import { createRequire } from 'module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
/** `node:sqlite` is built in from Node 22.5 and `StatementSync.columns()` from 22.16; older Nodes skip these checks. */
const sqlite = (() => {
  try {
    const mod = require('node:sqlite') as { DatabaseSync: new (path: string) => any };
    const probe = new mod.DatabaseSync(':memory:');
    const ok = typeof probe.prepare('SELECT 1 AS a').columns === 'function';
    probe.close();
    return ok ? mod : null;
  } catch {
    return null;
  }
})();
const DatabaseSync = sqlite?.DatabaseSync;
const describeIfSqlite = DatabaseSync ? describe : describe.skip;

/** The rqlite client the app code under test sees, backed by whichever `node:sqlite` database is current. */
vi.mock('@/lib/db/rqlite-client', () => {
  let db: any = null;
  const run = (sql: string, params: unknown[] = []) => {
    const statement = db.prepare(sql);
    return params.length ? statement.run(...params) : statement.run();
  };
  const client = {
    use(next: any) { db = next; },
    async query(sql: string, params: unknown[] = []) {
      const statement = db.prepare(sql);
      const rows = params.length ? statement.all(...params) : statement.all();
      const columns = statement.columns().map((c: any) => c.name);
      return { columns, types: columns.map(() => ''), values: rows.map((row: any) => columns.map((c: string) => row[c])) };
    },
    async execute(sql: string, params: unknown[] = []) {
      const result = run(sql, params);
      return { last_insert_id: String(result.lastInsertRowid ?? ''), rows_affected: Number(result.changes ?? 0) };
    },
    async executeBatch(statements: { sql: string; params?: unknown[] }[], options: { transaction?: boolean } = {}) {
      if (!statements.length) return [];
      if (options.transaction) db.exec('BEGIN');
      try {
        const out = statements.map(s => {
          const result = run(s.sql, s.params || []);
          return { last_insert_id: String(result.lastInsertRowid ?? ''), rows_affected: Number(result.changes ?? 0) };
        });
        if (options.transaction) db.exec('COMMIT');
        return out;
      } catch (err) {
        if (options.transaction) db.exec('ROLLBACK');
        throw err;
      }
    },
    // Mirrors rqlite /db/load: the text runs as it is, and a failure rolls back the transaction the text opened itself
    // (rqlite 9.4.5 issues ROLLBACK on the connection when a statement fails).
    async load(data: string | Uint8Array) {
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      try {
        db.exec(text);
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* no transaction was open */ }
        throw new Error(`rqlite load failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    // Mirrors rqlite /db/backup: the whole database as a SQL dump, which /db/load puts back (the restore path takes one
    // before it writes and loads it back when something fails).
    async backup() {
      const literal = (v: unknown) => (v === null || v === undefined ? 'NULL'
        : typeof v === 'number' || typeof v === 'bigint' ? String(v)
          : `'${String(v).replace(/'/g, "''")}'`);
      const lines = ['BEGIN TRANSACTION;'];
      for (const table of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
        lines.push(`DROP TABLE IF EXISTS ${table.name};`, `${table.sql};`);
        for (const row of db.prepare(`SELECT * FROM "${table.name}"`).all()) {
          const cols = Object.keys(row);
          lines.push(`INSERT INTO ${table.name} (${cols.join(', ')}) VALUES (${cols.map((c: string) => literal(row[c])).join(', ')});`);
        }
      }
      for (const index of db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all()) {
        lines.push(`${index.sql};`);
      }
      lines.push('COMMIT;');
      return new TextEncoder().encode(lines.join('\n'));
    },
  };
  return {
    rqlite: client,
    rowsToObjects: (r: { columns: string[]; values: unknown[][] }) =>
      r.values.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
    isNoQuorumError: () => false,
  };
});
vi.mock('@/lib/auth/user-status', () => ({ invalidateUserStatus: () => {} }));
vi.mock('@/lib/auth/api-key-auth', () => ({ invalidateApiKeyCache: () => {} }));
vi.mock('@/lib/permissions/store', () => ({ invalidatePermissionCache: () => {} }));

import { rqlite } from '@/lib/db/rqlite-client';
import { BACKUP_TABLES, exportDatabase, importDatabase } from './backup';
import { MIGRATIONS, SCHEMA_VERSION, runMigrations, skipAppliedAddColumns } from './migrations';

const selectDb = (db: unknown) => (rqlite as unknown as { use(next: unknown): void }).use(db);

/**
 * BACKUP_TABLES as it was before it grew (PR #278 adds the secrets, package, gate, display and transfer tables). A dump
 * taken by an older build holds exactly this list, so these are the dumps a stuck install restored. Frozen on
 * purpose: the current list grows, and a dump of version N does not contain a table its build did not back up.
 */
const PRE_278_BACKUP_TABLES = [
  'ssh_keys', 'servers', 'dashboards', 'widgets', 'alert_rules', 'notifications', 'notification_channels',
  'app_config', 'users', 'sessions', 'audit_log', 'host_snapshots', 'metric_rollups', 'metric_samples',
  'custom_widgets', 'api_keys', 'permission_groups', 'permission_grants', 'server_groups', 'server_group_members',
  'user_groups', 'api_key_groups', 'permission_definitions', 'widget_packages', 'metric_definitions',
  'access_requests', 'task_dismissals', 'schedules', 'schedule_runs', 'notification_deliveries', 'phone_links',
];

function open(): any {
  const db = new DatabaseSync!(':memory:');
  // rqlite runs without -fk (see s6-overlay/s6-rc.d/rqlite/run), so a restore never trips a foreign key.
  db.exec('PRAGMA foreign_keys = OFF');
  return db;
}

/** A database as `version` left it: every migration up to it, data steps and schema_migrations rows included. */
async function buildDatabase(upTo: number): Promise<any> {
  const db = open();
  selectDb(db);
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
  for (const migration of MIGRATIONS.filter(m => m.version <= upTo)) {
    const dataStatements = migration.data ? await migration.data() : [];
    for (const sql of migration.statements) db.exec(sql);
    for (const { sql, params } of dataStatements) {
      const statement = db.prepare(sql);
      if (params && params.length) statement.run(...params);
      else statement.run();
    }
    db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(migration.version, migration.name);
  }
  return db;
}

const tableNames = (db: any): string[] =>
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r: any) => r.name);

/**
 * The SQL dump of a database at `version`, taken by the real dump builder. With `tables` the builder runs with that
 * table list instead of the current BACKUP_TABLES, which is how a dump of an older build looks.
 */
async function dumpAt(version: number, tables?: string[]): Promise<{ dump: string; source: any }> {
  const source = await buildDatabase(version);
  selectDb(source);
  const saved = tables ? BACKUP_TABLES.splice(0, BACKUP_TABLES.length, ...tables) : null;
  try {
    return { dump: String((await exportDatabase({ format: 'sql' })).body), source };
  } finally {
    if (saved) BACKUP_TABLES.splice(0, BACKUP_TABLES.length, ...saved);
  }
}

/** The tables a dump replaces, read from its DROP TABLE lines. */
const dumpTableNames = (dump: string): string[] =>
  Array.from(dump.matchAll(/^DROP TABLE IF EXISTS (\w+);$/gm)).map(match => match[1]).sort();

function sorted(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
    : v)));
}

/** Every table, its DDL and its rows - compared before and after a second migration run. */
function snapshot(db: any): unknown {
  return sorted(Object.fromEntries(tableNames(db).sort().map(table => [table, {
    sql: db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql,
    indexes: db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name").all(table),
    rows: db.prepare(`SELECT * FROM "${table}"`).all(),
  }])));
}

function columnsOf(db: any, table: string): string[] {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row: any) => String(row.name));
}

/**
 * Rows in tables a dump does not hold (BACKUP_TABLES is the dump's table list). Each one must survive a restore of an
 * older dump and the migrations that follow.
 */
const NEWER_ROWS: { table: string; key: string[]; rows: Record<string, unknown>[] }[] = [
  { table: 'password_resets', key: ['id'], rows: [
    { id: 'pr1', user_id: 'u1', token_hash: 'hash', expires_at: '2030-01-01 00:00:00' },
  ] },
  { table: 'mfa_challenges', key: ['id'], rows: [
    { id: 'mc1', user_id: 'u1', method: 'totp', code_hash: 'hash', expires_at: '2030-01-01 00:00:00' },
  ] },
  // Two actions of one widget type running at once: allowed since V14, so V12's old unique index cannot be recreated.
  { table: 'package_jobs', key: ['id'], rows: [
    { id: 'j1', package_id: 'pkg', widget_type: 'demo', action_id: 'a1', server_id: 's1', status: 'running', started_at: 1, updated_at: 1 },
    { id: 'j2', package_id: 'pkg', widget_type: 'demo', action_id: 'a2', server_id: 's1', status: 'running', started_at: 2, updated_at: 2 },
  ] },
  // The package is not in the restored widget_packages: V22's old DELETE of orphaned entries would remove it.
  { table: 'widget_credentials', key: ['id'], rows: [
    { id: 'wc1', package_id: 'pkg-installed-after-the-dump', kind: 'git', name: 'token', secrets_enc: 'enc' },
  ] },
  { table: 'widget_package_history', key: ['id'], rows: [
    { id: 'wph1', package_id: 'pkg', version: '1.0.0', manifest: '{}', source: 'github', source_repo: 'reallango/Bosun' },
  ] },
  { table: 'reachability_gates', key: ['id'], rows: [
    { id: 'rg1', server_id: 's1', widget_type: 'demo', resource_kind: 'container', resource_name: 'c1', url: 'http://x',
      urls: '["http://x"]', mode: 'all', created_by_type: 'user', created_by_id: 'u1', created_by_name: 'A',
      created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00' },
  ] },
  { table: 'widget_repositories', key: ['id'], rows: [
    { id: 'mine', name: 'Mine', repo: 'me/widgets', path: 'widgets', created_at: '2026-01-01 00:00:00' },
  ] },
  { table: 'screen_dataset_cache', key: ['cache_key'], rows: [
    { cache_key: 'k1', server_id: 's1', widget_type: 'demo', dataset_id: 'd1', data: '{}',
      collected_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00' },
  ] },
  { table: 'registry_budget', key: ['registry', 'login'], rows: [
    { registry: 'docker.io', login: '', window_start: 1, window_sec: 300, limit_count: 100, updated_at: 1, limit_reported: 1 },
  ] },
  { table: 'registry_digests', key: ['registry', 'ref'], rows: [
    { registry: 'docker.io', ref: 'alpine:3', digest: 'sha256:x', checked_at: 1 },
  ] },
  { table: 'display_sessions', key: ['id'], rows: [
    { id: 'ds1', user_id: 'u1', server_id: 's1', vm_id: 'vm1', host: 'h', port: 5900, permission: 'p',
      created_at: '2026-01-01 00:00:00', expires_at: '2027-01-01 00:00:00', used_at: '2026-01-01 00:01:00', config: '{}' },
  ] },
  { table: 'secrets', key: ['id'], rows: [
    { id: 'sec1', name: 'deploy', value_enc: 'enc', created_by: '{"type":"user","id":"u1","name":"A"}',
      expires_at: '2030-01-01 00:00:00', use_group_id: 'g1', instance_id: 'inst1' },
  ] },
  { table: 'secret_uses', key: ['id'], rows: [
    { id: 'su1', secret_id: 'sec1', used_at: 1, sink: 'display.type', principal: '{}', outcome: 'success' },
  ] },
  { table: 'os_packages', key: ['id'], rows: [
    { id: 'op1', name: 'Ubuntu', version: '24.04', source: 'bundled', manifest: '{}' },
  ] },
  { table: 'os_package_history', key: ['id'], rows: [
    { id: 'oph1', package_id: 'op1', version: '22.04', manifest: '{}', source: 'bundled' },
  ] },
  { table: 'transfers', key: ['id'], rows: [
    { id: 't1', from_server_id: 's1', from_path: '/a', to_server_id: 's2', to_dir: '/b', mode: 'copy', conflict: 'skip',
      status: 'done', created_at: 1, updated_at: 1 },
  ] },
  { table: 'oidc_identities', key: ['id'], rows: [
    { id: 'oi1', user_id: 'u1', issuer: 'https://idp', subject: 'sub1' },
  ] },
  { table: 'secret_standing_grants', key: ['id'], rows: [
    { id: 'ssg1', group_id: 'g1', sink: 'terminal.send', name_pattern: '*', expires_at: '2030-01-01 00:00:00', created_by: 'u1' },
  ] },
  { table: 'owned_objects', key: ['id'], rows: [
    { id: 'oo1', server_id: 's1', kind: 'container', status: 'owned', instance: 'inst1' },
  ] },
];

function insertNewerRows(db: any): void {
  for (const { table, rows } of NEWER_ROWS) {
    for (const row of rows) {
      const columns = Object.keys(row);
      db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
        .run(...columns.map(c => row[c as keyof typeof row]));
    }
  }
}

function newerRows(db: any): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const { table, key, rows } of NEWER_ROWS) {
    out[table] = rows.map(row => {
      const where = key.map(c => `${c} = ?`).join(' AND ');
      const found = db.prepare(`SELECT * FROM ${table} WHERE ${where}`).get(...key.map(c => row[c]));
      if (!found) return { missing: row };
      return Object.fromEntries(Object.keys(row).map(c => [c, found[c]]));
    });
  }
  return out;
}

const expectedNewerRows = () => Object.fromEntries(NEWER_ROWS.map(({ table, rows }) => [table, rows]));

/** The database a current install has: every migration applied, plus rows in the tables a dump does not hold. */
async function currentDatabase(): Promise<any> {
  const db = await buildDatabase(SCHEMA_VERSION);
  insertNewerRows(db);
  return db;
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

/** Tables, their columns and their indexes - what a migration is allowed to change. */
function schemaOf(db: any): unknown {
  return sorted(tableNames(db).sort().map(table => ({
    table,
    sql: db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get('table', table).sql,
    columns: db.prepare(`PRAGMA table_info(${table})`).all().map((c: any) => `${c.name} ${c.type} ${c.notnull} ${c.dflt_value}`),
    indexes: db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name").all(table),
  })));
}

describeIfSqlite('the ADD COLUMN skipping', () => {
  it('gives a fresh install exactly the schema it has without the skipping', async () => {
    const skipped = open();
    selectDb(skipped);
    await runMigrations();
    // buildDatabase() runs the statements of every migration as they are, i.e. with nothing skipped.
    const plain = await buildDatabase(SCHEMA_VERSION);
    expect(schemaOf(skipped)).toEqual(schemaOf(plain));
  });

  it('keeps an ADD COLUMN for a table the same batch creates or renames to', async () => {
    // The columns are read before the batch runs, so a table this batch creates is not there yet: skipping would drop
    // the column from every fresh install.
    const columns = new Map<string, Set<string>>([
      ['older', new Set(['a', 'b'])],
      ['older_kept', new Set(['a', 'b'])],
    ]);
    const lookup = async (table: string) => columns.get(table) ?? null;
    const kept = await skipAppliedAddColumns([
      { sql: 'CREATE TABLE brand_new (a TEXT)' },
      { sql: 'ALTER TABLE brand_new ADD COLUMN b TEXT' },
      { sql: 'CREATE TABLE IF NOT EXISTS missing (a TEXT)' },
      { sql: 'ALTER TABLE missing ADD COLUMN b TEXT' },
      { sql: 'CREATE TABLE rebuild_v1 (a TEXT)' },
      { sql: 'DROP TABLE older' },
      { sql: 'ALTER TABLE rebuild_v1 RENAME TO older' },
      { sql: 'ALTER TABLE older ADD COLUMN b TEXT' },
      // IF NOT EXISTS on a table that is already there: the current columns still decide, so a re-run stays safe.
      { sql: 'CREATE TABLE IF NOT EXISTS older_kept (a TEXT)' },
      { sql: 'ALTER TABLE older_kept ADD COLUMN b TEXT' },
    ], lookup);
    expect(kept.map(s => s.sql)).toEqual([
      'CREATE TABLE brand_new (a TEXT)',
      'ALTER TABLE brand_new ADD COLUMN b TEXT',
      'CREATE TABLE IF NOT EXISTS missing (a TEXT)',
      'ALTER TABLE missing ADD COLUMN b TEXT',
      'CREATE TABLE rebuild_v1 (a TEXT)',
      'DROP TABLE older',
      'ALTER TABLE rebuild_v1 RENAME TO older',
      'ALTER TABLE older ADD COLUMN b TEXT',
      'CREATE TABLE IF NOT EXISTS older_kept (a TEXT)',
    ]);
  });

  it('still skips an ADD COLUMN whose table is gone or whose column is there', async () => {
    const lookup = async (table: string) => (table === 'gone' ? null : new Set(['a', 'b']));
    const kept = await skipAppliedAddColumns([
      { sql: 'ALTER TABLE gone ADD COLUMN c TEXT' },
      { sql: 'ALTER TABLE there ADD COLUMN b TEXT' },
      { sql: 'ALTER TABLE there ADD COLUMN c TEXT' },
    ], lookup);
    expect(kept.map(s => s.sql)).toEqual(['ALTER TABLE there ADD COLUMN c TEXT']);
  });
});

describeIfSqlite('restoring a SQL dump taken before the current schema', () => {
  it('keeps a frozen table list for the old dumps (not the growing current one)', () => {
    // The list above is what an old dump holds. It must not follow BACKUP_TABLES when that grows (#278): a dump of
    // version N does not contain a table its build did not back up, and this test is about restoring exactly such a
    // dump.
    expect(PRE_278_BACKUP_TABLES).not.toContain('secrets');
    expect(PRE_278_BACKUP_TABLES).toContain('servers');
    expect(new Set(PRE_278_BACKUP_TABLES).size).toBe(PRE_278_BACKUP_TABLES.length);
  });

  it('is one transaction: a dump that fails halfway leaves the database as it was', async () => {
    const db = await currentDatabase();
    const before = snapshot(db);

    // A dump of a version-20 install, broken in the middle: without the transaction its first DROP TABLE would stay.
    const { dump } = await dumpAt(20, PRE_278_BACKUP_TABLES);
    expect(dump).toMatch(/^-- Bosun SQL dump/);
    expect(dump).toContain('BEGIN TRANSACTION;');
    expect(dump.trimEnd().endsWith('COMMIT;')).toBe(true);
    const broken = dump.replace('\nCOMMIT;', "\nINSERT INTO no_such_table (x) VALUES (1);\nCOMMIT;");
    expect(broken).not.toBe(dump);

    selectDb(db);
    await expect(importDatabase(Buffer.from(broken), { replace: true })).rejects.toThrow(/rqlite load failed/);
    expect(snapshot(db)).toEqual(before);
  });

  it('runs the migrations after a restore of every older version, keeps the newer tables and is idempotent', async () => {
    for (let version = 1; version < SCHEMA_VERSION; version++) {
      const { dump, source } = await dumpAt(version, PRE_278_BACKUP_TABLES);

      // The dump holds exactly the tables of its time (that era's BACKUP_TABLES) plus schema_migrations: a table the
      // dump does not hold is what keeps its current shape after the restore.
      const dumped = dumpTableNames(dump);
      const expected = [...PRE_278_BACKUP_TABLES, 'schema_migrations']
        .filter(t => tableNames(source).includes(t)).sort();
      expect(dumped, `at ${version}`).toEqual(expected);
      for (const table of NEWER_ROWS.map(row => row.table)) {
        expect(dumped, `${table} at ${version}`).not.toContain(table);
      }

      const db = await currentDatabase();
      selectDb(db);
      await importDatabase(Buffer.from(dump), { replace: true });

      expect(Number(db.prepare('SELECT MAX(version) FROM schema_migrations').get()['MAX(version)']), `after ${version}`).toBe(SCHEMA_VERSION);
      expect(tableNames(db), `after ${version}`).not.toContain('container_gates');
      expect(columnsOf(db, 'secrets'), `after ${version}`).toEqual(expect.arrayContaining(['expires_at', 'use_group_id', 'instance_id']));
      expect(newerRows(db), `after restoring ${version}`).toEqual(expectedNewerRows());

      // Running the migrations again changes nothing.
      const before = snapshot(db);
      await runMigrations();
      expect(snapshot(db), `second run after ${version}`).toEqual(before);
    }
  }, 120_000);

  it('recovers a database that failed on "duplicate column name: use_group_id"', async () => {
    // The reported state: a dump from V43 restored over the current install.
    const { dump } = await dumpAt(43, PRE_278_BACKUP_TABLES);

    const db = await currentDatabase();
    selectDb(db);
    await rqlite.load(dump, 'text/plain');
    // This is what the old build ran and failed on: secrets is newer than the dump and already has the column.
    expect(() => db.exec('ALTER TABLE secrets ADD COLUMN use_group_id TEXT')).toThrow(/duplicate column name: use_group_id/);

    await runMigrations();
    expect(newerRows(db).secrets).toEqual(expectedNewerRows().secrets);
    expect(newerRows(db)['secret_standing_grants']).toEqual(expectedNewerRows()['secret_standing_grants']);
  });

  it('restores a dump made with the current table list and migrates', async () => {
    for (const version of [19, 30, 43, SCHEMA_VERSION]) {
      const { dump, source } = await dumpAt(version);
      const dumped = dumpTableNames(dump);
      // The dump holds every current BACKUP_TABLE that exists at that version, plus schema_migrations.
      const expected = Array.from(new Set([...BACKUP_TABLES, 'schema_migrations']))
        .filter(t => tableNames(source).includes(t)).sort();
      expect(dumped, `at ${version}`).toEqual(expected);

      const db = await currentDatabase();
      selectDb(db);
      await importDatabase(Buffer.from(dump), { replace: true });

      expect(Number(db.prepare('SELECT MAX(version) FROM schema_migrations').get()['MAX(version)']), `after ${version}`).toBe(SCHEMA_VERSION);
      expect(tableNames(db), `after ${version}`).not.toContain('container_gates');
      // A table the dump holds was replaced by it (it has no rows for these); a table it does not hold keeps its rows:
      // a restore never drops a table the dump does not know.
      const found = newerRows(db);
      for (const { table, rows } of NEWER_ROWS) {
        expect(found[table], `${table} after ${version}`).toEqual(dumped.includes(table) ? rows.map(row => ({ missing: row })) : rows);
      }

      const before = snapshot(db);
      await runMigrations();
      expect(snapshot(db), `second run after ${version}`).toEqual(before);
    }
  }, 120_000);
});
