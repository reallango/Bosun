import { describe, expect, it } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('owned objects migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'owned_objects');
  const sql = migration?.statements.join('\n') ?? '';

  it('is the newest migration and the schema version the build expects', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(48);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(48);
    expect(SCHEMA_VERSION).toBe(48);
  });

  it('creates the generic owned_objects table with the report columns', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS owned_objects');
    for (const column of ['id', 'server_id', 'kind', 'name', 'owner', 'owner_name', 'instance', 'status', 'image', 'stack', 'privileged', 'risky', 'docker_id', 'first_seen', 'last_seen', 'missing_scans', 'note', 'suggestion', 'orphan']) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain('id TEXT PRIMARY KEY');
    expect(CORE_TABLES).toContain('owned_objects');
  });

  it('indexes the report by server and status, and by instance for a cleanup', () => {
    expect(sql).toContain('idx_owned_objects_server_status ON owned_objects(server_id, status)');
    expect(sql).toContain('idx_owned_objects_instance ON owned_objects(instance)');
  });
});
