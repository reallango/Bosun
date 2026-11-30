import { describe, expect, it } from 'vitest';
import { MIGRATIONS, SCHEMA_VERSION } from './index';

describe('the reachability_gate_urls migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'reachability_gate_urls');

  it('is the newest migration and adds a URL list and a mode', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(30);
    expect(SCHEMA_VERSION).toBe(30);
    expect(migration!.statements.join('\n')).toContain('ADD COLUMN urls TEXT NOT NULL DEFAULT');
    expect(migration!.statements.join('\n')).toContain('ADD COLUMN mode TEXT NOT NULL DEFAULT');
  });

  it('moves every existing single URL into a one-element list', () => {
    expect(migration!.statements.join('\n')).toMatch(/UPDATE reachability_gates SET urls = json_array\(url\)/);
  });
});
