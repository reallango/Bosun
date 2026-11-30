import { describe, it, expect } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('the widget_package_history migration', () => {
  const m = MIGRATIONS.find(x => x.name === 'widget_package_history')!;
  const sql = m?.statements.join('\n') ?? '';

  it('is the newest migration', () => {
    expect(m).toBeDefined();
    expect(m.version).toBe(25);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(31);
    expect(SCHEMA_VERSION).toBe(31);
    expect(MIGRATIONS.filter(x => x.version === 25)).toHaveLength(1);
    expect(new Set(MIGRATIONS.map(x => x.version)).size).toBe(MIGRATIONS.length);
  });

  it('keeps the manifest, files and origin of every replaced version', () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS widget_package_history/);
    for (const column of ['id', 'package_id', 'version', 'manifest', 'files', 'source', 'source_ref', 'replaced_at']) {
      expect(sql, column).toMatch(new RegExp(`\\b${column}\\b`));
    }
  });

  it('indexes the package and when it was replaced', () => {
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_widget_package_history_package ON widget_package_history\(package_id, replaced_at\)/);
  });

  it('is part of the core schema, so a database without it is reported', () => {
    expect(CORE_TABLES).toContain('widget_package_history');
  });
});
