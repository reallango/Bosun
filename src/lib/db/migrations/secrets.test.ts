import { describe, expect, it } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('secrets migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'secrets');
  const sql = migration?.statements.join('\n') ?? '';

  it('is the secrets migration', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(37);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(39);
    expect(SCHEMA_VERSION).toBe(39);
  });

  it('adds an optional expiry in V38', () => {
    const expiry = MIGRATIONS.find(m => m.name === 'secret_expiry');
    expect(expiry).toBeDefined();
    expect(expiry!.version).toBe(38);
    expect(expiry!.statements.join('\n')).toContain('ALTER TABLE secrets ADD COLUMN expires_at DATETIME');
  });

  it('creates the secrets table with encrypted values and a unique name', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS secrets');
    expect(sql).toContain('name TEXT NOT NULL UNIQUE');
    expect(sql).toContain('value_enc TEXT NOT NULL');
    expect(sql).toContain('server_id TEXT REFERENCES servers(id) ON DELETE CASCADE');
    expect(sql).toContain('created_by TEXT NOT NULL');
    expect(CORE_TABLES).toContain('secrets');
  });

  it('stores the use policy on the row', () => {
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
