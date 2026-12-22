import { describe, expect, it } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('the oidc_identities migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'oidc_identities');
  const sql = migration?.statements.join('\n') ?? '';

  it('is the latest migration', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(43);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBeGreaterThanOrEqual(43);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(43);
    expect(MIGRATIONS.filter(m => m.version === 43)).toHaveLength(1);
  });

  it('creates the table with the documented columns', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS oidc_identities');
    for (const column of ['id', 'user_id', 'issuer', 'subject', 'email_at_link_time', 'created_at', 'last_login_at']) {
      expect(sql, column).toContain(column);
    }
  });

  it('locks one identity per issuer and subject', () => {
    expect(sql).toMatch(/UNIQUE\(issuer, subject\)/);
  });

  it('removes identities when their user is deleted', () => {
    expect(sql).toMatch(/user_id TEXT NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
    expect(sql).toMatch(/idx_oidc_identities_user ON oidc_identities\(user_id\)/);
  });

  it('is part of the core schema', () => {
    expect(CORE_TABLES).toContain('oidc_identities');
  });
});
