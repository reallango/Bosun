/**
 * V40 rebuilds `servers` to drop the closed platform CHECK. These tests execute the real migration SQL on an in-memory
 * SQLite database, so the column/index/foreign-key parity is checked against what the earlier migrations actually build,
 * not against a hand-written copy.
 */
import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS } from './index';

const require = createRequire(import.meta.url);
/** `node:sqlite` is built in from Node 22.5; on an older Node the executed checks are skipped (see the PR). */
const sqlite = (() => {
  try { return require('node:sqlite') as { DatabaseSync: new (path: string) => any }; } catch { return null; }
})();
const DatabaseSync = sqlite?.DatabaseSync;
const describeIfSqlite = DatabaseSync ? describe : describe.skip;

const V40 = 40;

function open(): any {
  const db = new DatabaseSync!(':memory:');
  db.exec('PRAGMA foreign_keys = OFF');
  return db;
}

function applyFrom(db: any, fromVersion: number, toVersion: number): void {
  for (const migration of MIGRATIONS.filter(m => m.version >= fromVersion && m.version <= toVersion)) {
    for (const statement of migration.statements) db.exec(statement);
  }
}

const rows = (db: any, sql: string): any[] => db.prepare(sql).all().map((row: any) => ({ ...row }));
const serverSql = (db: any): string =>
  String(rows(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'servers'")[0]?.sql ?? '');
const compact = (sql: string): string =>
  sql.replace(/"/g, '').replace(/\s+/g, '').replace(/CHECK\(platformIN\('linux','windows'\)\)/, '');

describeIfSqlite('V40 os_packages migration', () => {
  it('rebuilds servers with the same columns, indexes and foreign keys, minus the platform CHECK', () => {
    const db = open();
    applyFrom(db, 1, 39);

    const beforeColumns = rows(db, 'PRAGMA table_info(servers)');
    const beforeIndexes = rows(db, 'PRAGMA index_list(servers)');
    const beforeForeignKeys = rows(db, 'PRAGMA foreign_key_list(servers)');
    const beforeSql = serverSql(db);

    db.exec("INSERT INTO servers (id, name, hostname, ssh_user, platform, notes) VALUES ('s1', 'one', 'one.test', 'root', 'linux', 'keep me')");
    db.exec("INSERT INTO servers (id, name, hostname, ssh_user, platform) VALUES ('s2', 'two', 'two.test', 'Administrator', 'windows')");

    applyFrom(db, V40, V40);

    expect(rows(db, 'PRAGMA table_info(servers)')).toEqual(beforeColumns);
    expect(rows(db, 'PRAGMA index_list(servers)')).toEqual(beforeIndexes);
    expect(rows(db, 'PRAGMA foreign_key_list(servers)')).toEqual(beforeForeignKeys);

    expect(beforeSql).toContain("CHECK (platform IN ('linux', 'windows'))");
    expect(serverSql(db)).not.toContain('CHECK');
    expect(compact(serverSql(db))).toBe(compact(beforeSql));

    expect(rows(db, "SELECT id, platform, notes FROM servers ORDER BY id")).toEqual([
      { id: 's1', platform: 'linux', notes: 'keep me' },
      { id: 's2', platform: 'windows', notes: null },
    ]);
  });

  it('refuses an unknown platform before V40 and accepts it after', () => {
    const before = open();
    applyFrom(before, 1, 39);
    expect(() => before.exec("INSERT INTO servers (id, name, hostname, ssh_user, platform) VALUES ('x', 'x', 'x.test', 'root', 'freebsd')")).toThrow(/CHECK constraint failed/);

    const after = open();
    applyFrom(after, 1, V40);
    expect(() => after.exec("INSERT INTO servers (id, name, hostname, ssh_user, platform) VALUES ('x', 'x', 'x.test', 'root', 'freebsd')")).not.toThrow();
    expect(rows(after, "SELECT platform FROM servers WHERE id = 'x'")).toEqual([{ platform: 'freebsd' }]);
  });

  it('creates the empty os_packages and os_package_history tables', () => {
    const db = open();
    applyFrom(db, 1, V40);
    const tables = rows(db, "SELECT name FROM sqlite_master WHERE type = 'table'").map(row => row.name);
    expect(tables).toContain('os_packages');
    expect(tables).toContain('os_package_history');
    expect(rows(db, 'SELECT COUNT(*) AS n FROM os_packages')).toEqual([{ n: 0 }]);
    expect(rows(db, 'SELECT COUNT(*) AS n FROM os_package_history')).toEqual([{ n: 0 }]);
    expect(rows(db, 'PRAGMA table_info(os_packages)').map(row => row.name)).toEqual([
      'id', 'name', 'version', 'description', 'author', 'source', 'source_ref', 'manifest', 'files', 'protected',
      'installed_by', 'installed_at', 'updated_at', 'content_hash', 'source_repo',
    ]);
  });

  it('is harmless when it runs again on a database that already applied it', () => {
    const db = open();
    applyFrom(db, 1, 39);
    db.exec("INSERT INTO servers (id, name, hostname, ssh_user, platform) VALUES ('s1', 'one', 'one.test', 'root', 'linux')");
    applyFrom(db, V40, V40);

    const columns = rows(db, 'PRAGMA table_info(servers)');
    for (const statement of MIGRATIONS.find(m => m.version === V40)!.statements) db.exec(statement);

    expect(rows(db, 'PRAGMA table_info(servers)')).toEqual(columns);
    expect(rows(db, 'SELECT id, platform FROM servers')).toEqual([{ id: 's1', platform: 'linux' }]);
  });
});
