import { describe, it, expect } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('the registry_budget migrations', () => {
  const m = MIGRATIONS.find(x => x.name === 'registry_budget')!;
  const limits = MIGRATIONS.find(x => x.name === 'registry_budget_limits')!;

  it('create the shared budget and digest cache, then add the opt-in limit and backoff', () => {
    expect(m.version).toBe(32);
    expect(limits.version).toBe(33);
    expect(SCHEMA_VERSION).toBe(33);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(33);
    const sql = m.statements.join('\n');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS registry_budget');
    expect(sql).toContain('PRIMARY KEY (registry, login)');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS registry_digests');
    expect(sql).toContain('PRIMARY KEY (registry, ref)');
    const extra = limits.statements.join('\n');
    expect(extra).toContain('ADD COLUMN limit_reported INTEGER NOT NULL DEFAULT 0');
    expect(extra).toContain('ADD COLUMN backoff_until INTEGER NOT NULL DEFAULT 0');
    expect(CORE_TABLES).toContain('registry_budget');
    expect(CORE_TABLES).toContain('registry_digests');
  });
});
