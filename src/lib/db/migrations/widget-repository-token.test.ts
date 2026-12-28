import { describe, expect, it } from 'vitest';
import { MIGRATIONS, SCHEMA_VERSION } from './index';

describe('the widget repository access-token migration', () => {
  const m = MIGRATIONS.find(x => x.name === 'widget_repository_token')!;
  const sql = m?.statements.join('\n') ?? '';

  it('is the newest migration and the schema version the build expects', () => {
    expect(m).toBeDefined();
    expect(m.version).toBe(49);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(49);
    expect(SCHEMA_VERSION).toBe(49);
  });

  it('adds one nullable column, so existing repositories and older dumps keep working', () => {
    expect(sql).toMatch(/ALTER TABLE widget_repositories ADD COLUMN token_enc TEXT/);
    expect(sql).not.toMatch(/NOT NULL/);
    // A second migration must not try to add the column twice.
    expect(m.statements.filter(s => /token_enc/.test(s))).toHaveLength(1);
  });
});
