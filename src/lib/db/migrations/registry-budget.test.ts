import { describe, it, expect } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('the registry_budget migration', () => {
  const m = MIGRATIONS.find(x => x.name === 'registry_budget')!;

  it('is the newest migration and creates the shared budget and digest cache', () => {
    expect(m.version).toBe(32);
    expect(SCHEMA_VERSION).toBe(32);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(32);
    const sql = m.statements.join('\n');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS registry_budget');
    expect(sql).toContain('PRIMARY KEY (registry, login)');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS registry_digests');
    expect(sql).toContain('PRIMARY KEY (registry, ref)');
    expect(CORE_TABLES).toContain('registry_budget');
    expect(CORE_TABLES).toContain('registry_digests');
  });
});
