import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { SCHEMA_VERSION } from './index';
import { schemaVersionFromSource } from '../../../../scripts/schema-version.mjs';

const source = fs.readFileSync(path.join(process.cwd(), 'src/lib/db/migrations/index.ts'), 'utf8');

describe('the schema version the image workflow reads', () => {
  it('is the SCHEMA_VERSION this build expects', () => {
    // The image workflow runs scripts/schema-version.mjs and passes the answer as SCHEMA_VERSION, which becomes the
    // org.bosun.schema-version label. A rollback trusts that label, so the two must never drift apart.
    expect(schemaVersionFromSource(source)).toBe(SCHEMA_VERSION);
  });

  it('is the last entry of MIGRATIONS, including a multi-line one', () => {
    const sample = `export const MIGRATIONS: Migration[] = [
    { version: 1, name: 'baseline', statements: [] },
    {
        version: 7,
        name: 'last',
        statements: [],
    },
];

export const SCHEMA_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1].version;`;
    expect(schemaVersionFromSource(sample)).toBe(7);
  });

  it('refuses to guess when the list cannot be found', () => {
    expect(() => schemaVersionFromSource('export const OTHER = 1;')).toThrow(/MIGRATIONS/);
  });
});
