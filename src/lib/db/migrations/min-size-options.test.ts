import { describe, it, expect } from 'vitest';
import { MIGRATIONS, SCHEMA_VERSION } from './index';

describe('the min_size_options migration', () => {
  const migration = MIGRATIONS.find(x => x.name === 'min_size_options');
  const sql = migration?.statements.join('\n') ?? '';

  it('is the newest migration', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(27);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(40);
    expect(SCHEMA_VERSION).toBe(40);
    expect(MIGRATIONS.filter(x => x.version === 27)).toHaveLength(1);
  });

  it('stores the option list on instances and on custom widget definitions', () => {
    expect(sql).toMatch(/ALTER TABLE widgets ADD COLUMN grid_min_sizes TEXT/);
    expect(sql).toMatch(/ALTER TABLE custom_widgets ADD COLUMN min_sizes TEXT/);
  });
});
