import { describe, expect, it } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('screen dataset cache migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'screen_dataset_cache');

  it('is the latest migration and creates the cache table', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(29);
    expect(SCHEMA_VERSION).toBe(38);
    expect(migration!.statements.join('\n')).toContain('CREATE TABLE IF NOT EXISTS screen_dataset_cache');
    expect(migration!.statements.join('\n')).toContain('server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE');
    expect(CORE_TABLES).toContain('screen_dataset_cache');
  });

  it('keeps one row per key', () => {
    expect(migration!.statements.join('\n')).toContain('cache_key TEXT PRIMARY KEY');
  });
});
