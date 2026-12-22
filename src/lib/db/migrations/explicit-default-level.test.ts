import { describe, expect, it } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('explicit-only permissions migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'explicit_default_level');
  const sql = migration?.statements.join('\n') ?? '';

  it('is the newest migration', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(41);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(43);
    expect(SCHEMA_VERSION).toBe(43);
  });

  it('rebuilds permission_definitions with explicit as a default level', () => {
    expect(sql).toContain('CREATE TABLE permission_definitions_v41');
    expect(sql).toContain("CHECK (default_level IN ('viewer', 'operator', 'admin', 'explicit'))");
    expect(sql).toContain('INSERT INTO permission_definitions_v41');
    expect(sql).toContain('DROP TABLE permission_definitions');
    expect(sql).toContain('ALTER TABLE permission_definitions_v41 RENAME TO permission_definitions');
    expect(CORE_TABLES).toContain('permission_definitions');
  });
});
