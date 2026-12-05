import { describe, expect, it } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('the widget_repositories migration', () => {
  const m = MIGRATIONS.find(x => x.name === 'widget_repositories')!;
  const sql = m?.statements.join('\n') ?? '';

  it('is the newest migration', () => {
    expect(m).toBeDefined();
    expect(m.version).toBe(28);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(40);
    expect(SCHEMA_VERSION).toBe(40);
  });

  it('creates the repository table, seeds the built-in Bosun repository and selects it by default', () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS widget_repositories/);
    for (const column of ['id', 'name', 'repo', 'path', 'stable_ref', 'dev_ref', 'created_by', 'created_at']) {
      expect(sql, column).toMatch(new RegExp(`\\b${column}\\b`));
    }
    expect(sql).toMatch(/VALUES \('bosun', 'Bosun', 'reallango\/Bosun', 'widgets', 'main', 'dev', 1/);
    expect(sql).toMatch(/'widgets.source_repo', 'bosun'/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS idx_widget_repositories_repo/);
  });

  it('records the source repository on installed packages and their saved history', () => {
    expect(sql).toMatch(/ALTER TABLE widget_packages ADD COLUMN source_repo TEXT/);
    expect(sql).toMatch(/ALTER TABLE widget_package_history ADD COLUMN source_repo TEXT/);
    expect(sql).toMatch(/UPDATE widget_packages SET source_repo = 'reallango\/Bosun' WHERE source = 'github'/);
    expect(sql).toMatch(/UPDATE widget_package_history SET source_repo = 'reallango\/Bosun' WHERE source = 'github'/);
  });

  it('is part of the core schema', () => {
    expect(CORE_TABLES).toContain('widget_repositories');
  });
});
