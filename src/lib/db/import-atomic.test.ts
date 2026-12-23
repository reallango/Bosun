/**
 * A restore must not be able to lose the database.
 *
 * rqlite's /db/load runs an uploaded dump as it is: a file cut off after BEGIN left the node inside an open transaction,
 * and a dump that failed halfway left half a restore behind. So the dump is checked for completeness, a dump without a
 * transaction of its own is wrapped in one, and every format is backed up first - a failure after the first write loads
 * that snapshot back.
 *
 * `node:sqlite` stands in for rqlite behind a mocked client (the hot backup is a SQL dump of the in-memory database,
 * which /db/load puts back). On an older Node the executed checks are skipped.
 */
import { createRequire } from 'module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const sqlite = (() => {
  try {
    return require('node:sqlite') as { DatabaseSync: new (path: string) => any };
  } catch {
    return null;
  }
})();
const DatabaseSync = sqlite?.DatabaseSync;
const describeIfSqlite = DatabaseSync ? describe : describe.skip;

const state = vi.hoisted(() => ({
  db: null as any,
  DatabaseSync: null as any,
  /** Fails an executeBatch whose statements mention this text (a table, say). */
  failOn: null as string | null,
  backupError: null as Error | null,
  /** Fails only the load of a snapshot (the put-back), not the restore's own load. */
  snapshotLoadError: null as Error | null,
  migrationError: null as Error | null,
  loads: 0,
  loaded: [] as string[],
}));

const literal = (v: unknown) => (v === null || v === undefined ? 'NULL'
  : typeof v === 'number' || typeof v === 'bigint' ? String(v)
    : `'${String(v).replace(/'/g, "''")}'`);

/** rqlite's hot backup: every table, its rows and its indexes, as a SQL dump. */
function snapshotSql(): string {
  const lines = ['BEGIN TRANSACTION;'];
  for (const table of state.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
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
}

vi.mock('./rqlite-client', () => {
  const run = (sql: string, params: unknown[] = []) => {
    const statement = state.db.prepare(sql);
    return params.length ? statement.run(...params) : statement.run();
  };
  const client = {
    async query(sql: string, params: unknown[] = []) {
      const statement = state.db.prepare(sql);
      const rows = params.length ? statement.all(...params) : statement.all();
      const columns = statement.columns().map((c: any) => c.name);
      return { columns, types: columns.map(() => ''), values: rows.map((row: any) => columns.map((c: string) => row[c])) };
    },
    async execute(sql: string, params: unknown[] = []) {
      const result = run(sql, params);
      return { last_insert_id: String(result.lastInsertRowid ?? ''), rows_affected: Number(result.changes ?? 0) };
    },
    async executeBatch(statements: { sql: string; params?: unknown[] }[], options: { transaction?: boolean } = {}) {
      if (state.failOn && statements.some(s => s.sql.includes(state.failOn!))) throw new Error('disk I/O error');
      if (!statements.length) return [];
      if (options.transaction) state.db.exec('BEGIN');
      try {
        const out = statements.map(s => {
          const result = run(s.sql, s.params || []);
          return { last_insert_id: String(result.lastInsertRowid ?? ''), rows_affected: Number(result.changes ?? 0) };
        });
        if (options.transaction) state.db.exec('COMMIT');
        return out;
      } catch (err) {
        if (options.transaction) state.db.exec('ROLLBACK');
        throw err;
      }
    },
    async backup() {
      if (state.backupError) throw state.backupError;
      return new TextEncoder().encode(snapshotSql());
    },
    // rqlite /db/load: the text runs as it is and a failed statement rolls back the transaction the text opened.
    async load(data: string | Uint8Array, contentType?: string) {
      state.loads++;
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      state.loaded.push(text);
      if (contentType === 'application/octet-stream' && state.snapshotLoadError) throw state.snapshotLoadError;
      try {
        state.db.exec(text);
      } catch (err) {
        try { state.db.exec('ROLLBACK'); } catch { /* no transaction was open */ }
        throw new Error(`rqlite load failed: ${err instanceof Error ? err.message : String(err)}`);
      }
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

// The real migration list (a JSON backup is checked against it), with a runner the tests can make fail.
vi.mock('./migrations', async () => {
  const real = await vi.importActual<typeof import('./migrations')>('./migrations');
  return {
    ...real,
    runMigrations: async () => {
      if (state.migrationError) throw state.migrationError;
    },
  };
});

import { SCHEMA_VERSION } from './migrations';
import { importDatabase } from './backup';

const bytes = (text: string) => new TextEncoder().encode(text);

function sorted(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
    : v)));
}

function freshDb(): any {
  state.db = new DatabaseSync!(':memory:');
  state.db.exec('PRAGMA foreign_keys = OFF');
  state.db.exec(`
    CREATE TABLE ssh_keys (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE dashboards (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO ssh_keys VALUES ('k1', 'bosun');
    INSERT INTO servers VALUES ('s1', 'alpha');
    INSERT INTO dashboards VALUES ('d1', 'main');
  `);
  return state.db;
}

/** Every table, its DDL and its rows. */
function snapshot(): unknown {
  const db = state.db;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return sorted(Object.fromEntries(tables.map(({ name }: { name: string }) => [name, {
    sql: db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name).sql,
    rows: db.prepare(`SELECT * FROM "${name}"`).all(),
  }])));
}

const rows = (table: string) => sorted(state.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());

const jsonDoc = (tables: Record<string, unknown[]>) => bytes(JSON.stringify({
  meta: {
    format: 'json',
    formatVersion: 1,
    schemaVersion: String(SCHEMA_VERSION),
    tables: Object.keys(tables),
  },
  tables,
}));

beforeEach(() => {
  state.failOn = null;
  state.backupError = null;
  state.snapshotLoadError = null;
  state.migrationError = null;
  state.loads = 0;
  state.loaded = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describeIfSqlite('restoring a backup', () => {
  it('refuses a dump that opens a transaction and never commits, and touches nothing', async () => {
    const db = freshDb();
    const before = snapshot();

    // A cut-off download: rqlite would load this with HTTP 200 and leave the node inside an open transaction.
    const truncated = 'BEGIN TRANSACTION;\nDROP TABLE ssh_keys;\nCREATE TABLE ssh_keys (id TEXT PRIMARY KEY, name TEXT);\n';
    await expect(importDatabase(bytes(truncated), { replace: true })).rejects.toThrow(/incomplete/i);

    expect(state.loads).toBe(0);
    expect(snapshot()).toEqual(before);
  });

  it('wraps a dump without BEGIN in a transaction and warns that completeness cannot be checked', async () => {
    const db = freshDb();
    const oldDump = "DROP TABLE IF EXISTS ssh_keys;\nCREATE TABLE ssh_keys (id TEXT PRIMARY KEY, name TEXT);\n"
      + "INSERT INTO ssh_keys VALUES ('k2', 'restored');\n";

    const result = await importDatabase(bytes(oldDump), { replace: true });

    expect(result.warnings.join('\n')).toMatch(/does not open a transaction/);
    expect(state.loaded[0]).toMatch(/^BEGIN TRANSACTION;/);
    expect(state.loaded[0]).toMatch(/COMMIT;\s*$/);
    expect(rows('ssh_keys')).toEqual([{ id: 'k2', name: 'restored' }]);
    expect(db).toBe(state.db);
  });

  it('leaves the database unchanged when an old dump without BEGIN fails halfway', async () => {
    freshDb();
    const before = snapshot();

    const oldDump = "DROP TABLE IF EXISTS ssh_keys;\nCREATE TABLE ssh_keys (id TEXT PRIMARY KEY, name TEXT);\n"
      + 'INSERT INTO no_such_table (x) VALUES (1);\n';
    await expect(importDatabase(bytes(oldDump), { replace: true })).rejects.toThrow(/put back as it was/);

    // The wrap is what kept the first statements: rqlite rolled the transaction back instead of leaving them behind.
    expect(state.loaded[0]).toMatch(/^BEGIN TRANSACTION;/);
    expect(snapshot()).toEqual(before);
  });

  it('puts the old data back when the migrations fail after a good load', async () => {
    const db = freshDb();
    const dump = snapshotSql();
    db.exec("UPDATE servers SET name = 'changed'");

    state.migrationError = new Error('migration 49 failed');
    await expect(importDatabase(bytes(dump), { replace: true }))
      .rejects.toThrow(/migration 49 failed[\s\S]*put back as it was/);

    // The load itself succeeded (servers was 'alpha' in the dump); the put-back restored 'changed'.
    expect(rows('servers')).toEqual([{ id: 's1', name: 'changed' }]);
  });

  it('puts the first tables back when a JSON replace fails on the third', async () => {
    freshDb();
    const before = snapshot();

    state.failOn = 'dashboards';
    await expect(importDatabase(jsonDoc({
      ssh_keys: [{ id: 'k9', name: 'imported' }],
      servers: [{ id: 's9', name: 'imported' }],
      dashboards: [{ id: 'd9', name: 'imported' }],
    }), { replace: true })).rejects.toThrow(/dashboards[\s\S]*put back as it was/);

    expect(rows('ssh_keys')).toEqual([{ id: 'k1', name: 'bosun' }]);
    expect(rows('servers')).toEqual([{ id: 's1', name: 'alpha' }]);
    expect(snapshot()).toEqual(before);
  });

  it('refuses to start a restore when the database cannot be backed up first', async () => {
    freshDb();
    const before = snapshot();

    state.backupError = new Error('backup endpoint timed out');
    await expect(importDatabase(jsonDoc({ ssh_keys: [{ id: 'k9', name: 'imported' }] }), { replace: true }))
      .rejects.toThrow(/Refusing to restore[\s\S]*backup endpoint timed out/);

    expect(state.loads).toBe(0);
    expect(snapshot()).toEqual(before);
  });

  it('reports both errors when the snapshot cannot be put back', async () => {
    freshDb();

    state.failOn = 'dashboards';
    state.snapshotLoadError = new Error('no space left on device');
    await expect(importDatabase(jsonDoc({
      ssh_keys: [{ id: 'k9', name: 'imported' }],
      servers: [{ id: 's9', name: 'imported' }],
      dashboards: [{ id: 'd9', name: 'imported' }],
    }), { replace: true })).rejects.toThrow(/disk I\/O error[\s\S]*no space left on device[\s\S]*half-restored/);
  });
});
