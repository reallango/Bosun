import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

const require = createRequire(import.meta.url);
/** `node:sqlite` is built in from Node 22.5; on an older Node the executed checks are skipped. */
const sqlite = (() => {
  try { return require('node:sqlite') as { DatabaseSync: new (path: string) => any }; } catch { return null; }
})();
const DatabaseSync = sqlite?.DatabaseSync;
const describeIfSqlite = DatabaseSync ? describe : describe.skip;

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

const columns = (db: any, table: string): string[] =>
  db.prepare(`PRAGMA table_info(${table})`).all().map((row: any) => String(row.name));
const indexes = (db: any, table: string): string[] =>
  db.prepare(`PRAGMA index_list(${table})`).all().map((row: any) => String(row.name));

describe('secrets migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'secrets');
  const sql = migration?.statements.join('\n') ?? '';

  it('is the secrets migration', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(37);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(48);
    expect(SCHEMA_VERSION).toBe(48);
  });

  it('adds an optional expiry in V38', () => {
    const expiry = MIGRATIONS.find(m => m.name === 'secret_expiry');
    expect(expiry).toBeDefined();
    expect(expiry!.version).toBe(38);
    expect(expiry!.statements.join('\n')).toContain('ALTER TABLE secrets ADD COLUMN expires_at DATETIME');
  });

  it('adds one optional permission group in V44 without rebuilding the table', () => {
    const sharing = MIGRATIONS.find(m => m.name === 'secret_group_sharing');
    expect(sharing).toBeDefined();
    expect(sharing!.version).toBe(44);
    const sharingSql = sharing!.statements.join('\n');
    expect(sharingSql).toContain('ALTER TABLE secrets ADD COLUMN use_group_id TEXT');
    expect(sharingSql).toContain('CREATE INDEX IF NOT EXISTS idx_secrets_use_group ON secrets(use_group_id)');
    expect(sharingSql).not.toContain('DROP TABLE');
  });

  it('adds one optional instance label in V45 without rebuilding the table', () => {
    const label = MIGRATIONS.find(m => m.name === 'secret_instance');
    expect(label).toBeDefined();
    expect(label!.version).toBe(45);
    const labelSql = label!.statements.join('\n');
    expect(labelSql).toContain('ALTER TABLE secrets ADD COLUMN instance_id TEXT');
    expect(labelSql).toContain('CREATE INDEX IF NOT EXISTS idx_secrets_instance ON secrets(instance_id)');
    expect(labelSql).not.toContain('DROP TABLE');
  });

  it('adds standing grants for grant-only sinks in V46', () => {
    const standing = MIGRATIONS.find(m => m.name === 'secret_standing_grants');
    expect(standing).toBeDefined();
    expect(standing!.version).toBe(46);
    const standingSql = standing!.statements.join('\n');
    expect(standingSql).toContain('CREATE TABLE IF NOT EXISTS secret_standing_grants');
    expect(standingSql).toContain('name_pattern TEXT NOT NULL');
    expect(standingSql).toContain('expires_at DATETIME NOT NULL');
    expect(standingSql).toContain('CREATE INDEX IF NOT EXISTS idx_secret_standing_grants_sink_group ON secret_standing_grants(sink, group_id)');
    expect(standingSql).not.toContain('value_enc');
    expect(CORE_TABLES).toContain('secret_standing_grants');
  });

  it('creates the secrets table with encrypted values and a unique name', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS secrets');
    expect(sql).toContain('name TEXT NOT NULL UNIQUE');
    expect(sql).toContain('value_enc TEXT NOT NULL');
    expect(sql).toContain('server_id TEXT REFERENCES servers(id) ON DELETE CASCADE');
    expect(sql).toContain('created_by TEXT NOT NULL');
    expect(CORE_TABLES).toContain('secrets');
  });

  it('stores the use policy on the row and keeps the use_by CHECK', () => {
    expect(sql).toContain("allowed_sinks TEXT NOT NULL DEFAULT '[\"display.type\"]'");
    expect(sql).toContain("use_by TEXT NOT NULL DEFAULT 'creator' CHECK (use_by IN ('creator', 'any_with_permission'))");
    expect(sql).toContain('max_uses INTEGER');
    expect(sql).toContain('use_count INTEGER NOT NULL DEFAULT 0');
    expect(sql).toContain('notify_on_use INTEGER NOT NULL DEFAULT 0');
  });

  it('records every use and denial for the rate limit and audit trail', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS secret_uses');
    expect(sql).toContain('secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE');
    expect(sql).toContain("outcome TEXT NOT NULL CHECK (outcome IN ('success', 'denied'))");
    expect(sql).toContain('idx_secret_uses_secret_time');
    expect(CORE_TABLES).toContain('secret_uses');
  });
});

describeIfSqlite('V44 secret_group_sharing migration', () => {
  it('adds the column and index to a fresh database', () => {
    const db = open();
    applyFrom(db, 1, 44);
    expect(columns(db, 'secrets')).toContain('use_group_id');
    expect(indexes(db, 'secrets')).toContain('idx_secrets_use_group');
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'secrets'").get().sql)
      .toContain("use_by IN ('creator', 'any_with_permission')");
    db.close();
  });

  it('adds the column to a database migrated from V43 and keeps existing rows creator-only', () => {
    const db = open();
    applyFrom(db, 1, 43);
    expect(columns(db, 'secrets')).not.toContain('use_group_id');
    db.exec("INSERT INTO servers (id, name, hostname, ssh_user, platform) VALUES ('srv-1', 'one', 'one.test', 'root', 'linux')");
    db.exec(`INSERT INTO secrets (id, name, value_enc, created_by, use_by)
      VALUES ('s1', 'old/one', 'enc', '{"type":"user","id":"u1","name":"alice"}', 'creator')`);

    applyFrom(db, 44, 44);

    expect(columns(db, 'secrets')).toContain('use_group_id');
    expect(indexes(db, 'secrets')).toContain('idx_secrets_use_group');
    expect(db.prepare('SELECT name, use_by, use_group_id FROM secrets').all()).toEqual([
      { name: 'old/one', use_by: 'creator', use_group_id: null },
    ]);
    expect(() => db.exec("UPDATE secrets SET use_by = 'group' WHERE id = 's1'")).toThrow(/CHECK constraint failed/);
    db.close();
  });
});

describeIfSqlite('V45 secret_instance migration', () => {
  it('adds the column and index to a fresh database', () => {
    const db = open();
    applyFrom(db, 1, 45);
    expect(columns(db, 'secrets')).toContain('instance_id');
    expect(indexes(db, 'secrets')).toContain('idx_secrets_instance');
    db.close();
  });

  it('adds the column to a database migrated from V44 and leaves existing rows unlabelled', () => {
    const db = open();
    applyFrom(db, 1, 44);
    expect(columns(db, 'secrets')).not.toContain('instance_id');
    db.exec("INSERT INTO servers (id, name, hostname, ssh_user, platform) VALUES ('srv-1', 'one', 'one.test', 'root', 'linux')");
    db.exec(`INSERT INTO secrets (id, name, value_enc, created_by, use_by)
      VALUES ('s1', 'old/one', 'enc', '{"type":"user","id":"u1","name":"alice"}', 'creator')`);

    applyFrom(db, 45, 45);

    expect(columns(db, 'secrets')).toContain('instance_id');
    expect(indexes(db, 'secrets')).toContain('idx_secrets_instance');
    expect(db.prepare('SELECT name, instance_id FROM secrets').all()).toEqual([{ name: 'old/one', instance_id: null }]);
    db.exec("UPDATE secrets SET instance_id = 'lab-a' WHERE id = 's1'");
    expect(db.prepare("SELECT instance_id FROM secrets WHERE name = 'old/one'").get()).toEqual({ instance_id: 'lab-a' });
  });
});

describeIfSqlite('V46 secret_standing_grants migration', () => {
  it('creates the table and index on a fresh database', () => {
    const db = open();
    applyFrom(db, 1, 46);
    expect(columns(db, 'secret_standing_grants')).toEqual([
      'id', 'group_id', 'sink', 'name_pattern', 'server_id', 'expires_at', 'created_by', 'created_at',
    ]);
    expect(indexes(db, 'secret_standing_grants')).toContain('idx_secret_standing_grants_sink_group');
    db.close();
  });

  it('creates the table on a database migrated from V44 and leaves the secrets rows alone', () => {
    const db = open();
    applyFrom(db, 1, 44);
    db.exec("INSERT INTO servers (id, name, hostname, ssh_user, platform) VALUES ('srv-1', 'one', 'one.test', 'root', 'linux')");
    db.exec(`INSERT INTO secrets (id, name, value_enc, created_by, use_by)
      VALUES ('s1', 'lab/one', 'enc', '{"type":"user","id":"u1","name":"alice"}', 'creator')`);

    applyFrom(db, 46, 46);

    expect(columns(db, 'secret_standing_grants')).toContain('name_pattern');
    expect(db.prepare('SELECT name, value_enc FROM secrets').all()).toEqual([{ name: 'lab/one', value_enc: 'enc' }]);
    db.exec(`INSERT INTO secret_standing_grants (id, group_id, sink, name_pattern, expires_at, created_by)
      VALUES ('g1', 'grp-1', 'terminal.send', 'lab/*', '2030-01-01 00:00:00', 'u1')`);
    expect(db.prepare('SELECT name_pattern, created_at FROM secret_standing_grants').all()).toHaveLength(1);
    db.close();
  });
});

describe('V47 server_created_by migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'server_created_by');
  const sql = migration?.statements.join('\n') ?? '';

  it('adds one nullable column without rebuilding the table', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(47);
    expect(sql).toContain('ALTER TABLE servers ADD COLUMN created_by TEXT');
    expect(sql).not.toContain('DROP TABLE');
    expect(sql).not.toContain('NOT NULL');
  });
});

describeIfSqlite('V47 server_created_by migration', () => {
  it('adds the column to a fresh database', () => {
    const db = open();
    applyFrom(db, 1, 47);
    expect(columns(db, 'servers')).toContain('created_by');
    db.close();
  });

  it('adds the column to a database migrated from V46 and leaves existing rows NULL', () => {
    const db = open();
    applyFrom(db, 1, 46);
    expect(columns(db, 'servers')).not.toContain('created_by');
    db.exec("INSERT INTO servers (id, name, hostname, ssh_user, platform) VALUES ('srv-1', 'one', 'one.test', 'root', 'linux')");

    applyFrom(db, 47, 47);

    expect(columns(db, 'servers')).toContain('created_by');
    expect(db.prepare('SELECT name, created_by FROM servers').all()).toEqual([{ name: 'one', created_by: null }]);
    db.exec(`UPDATE servers SET created_by = '{"type":"api_key","id":"apikey:k1","name":"lab"}' WHERE id = 'srv-1'`);
    expect(db.prepare('SELECT created_by FROM servers WHERE id = ?').get('srv-1'))
      .toEqual({ created_by: '{"type":"api_key","id":"apikey:k1","name":"lab"}' });
    db.close();
  });
});
