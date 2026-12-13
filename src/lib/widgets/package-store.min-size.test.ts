/**
 * The custom_widgets.min_size column is NOT NULL, while a package may declare only widget-level min_sizes. This test
 * executes the real install SQL against the real migration schema (node:sqlite) for a first install and an upgrade, so
 * the ON CONFLICT path is checked against the constraint instead of a mock.
 */
import { createRequire } from 'module';
import { describe, expect, it, vi, beforeEach } from 'vitest';

const require = createRequire(import.meta.url);
const sqlite = (() => {
  try { return require('node:sqlite') as { DatabaseSync: new (path: string) => any }; } catch { return null; }
})();
const DatabaseSync = sqlite?.DatabaseSync;
const describeIfSqlite = DatabaseSync ? describe : describe.skip;

const h = vi.hoisted(() => ({
  statements: [] as { sql: string; params?: unknown[] }[],
  existing: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/db/rqlite-client', () => {
  const rowsToObjects = (result: { columns: string[]; values: unknown[][] }) =>
    (result.values ?? []).map(row => Object.fromEntries(result.columns.map((c, i) => [c, row[i]])));
  return {
    rowsToObjects,
    rqlite: {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM widget_packages WHERE id')) {
          if (!h.existing) return { columns: [], values: [] };
          return { columns: Object.keys(h.existing), values: [Object.values(h.existing)] };
        }
        if (sql.includes('COUNT(*)')) return { columns: ['c'], values: [[0]] };
        return { columns: [], values: [] };
      }),
      executeBatch: vi.fn(async (stmts: { sql: string; params?: unknown[] }[]) => {
        h.statements.push(...stmts);
        return stmts.map(() => ({ last_insert_id: '', rows_affected: 1 }));
      }),
      execute: vi.fn(async () => ({ last_insert_id: '', rows_affected: 1 })),
    },
  };
});
vi.mock('@/lib/permissions/store', () => ({ invalidatePermissionCache: () => {} }));
vi.mock('@/lib/widgets/runtime/execute', () => ({ invalidateRuntimeCache: () => {} }));
vi.mock('@/lib/widgets/materialize-db', () => ({ materializeNow: async () => {} }));
vi.mock('@/lib/widgets/bundled', () => ({
  markBundledRemoved: async () => {}, unmarkBundledRemoved: async () => {}, isBundledId: () => false,
}));
vi.mock('@/lib/widgets/update-check', () => ({ announceInstalled: async () => {} }));
vi.mock('@/lib/widgets/jobs/runtime', () => ({ cancelJob: async () => false }));
vi.mock('@/lib/widgets/jobs/store', () => ({ finishJob: async () => {}, getJob: async () => null }));

import { installPackage } from './package-store';
import { manifestToJson, validateManifest, type PackageManifest } from './package-manifest';
import { MIGRATIONS } from '@/lib/db/migrations';

const sizes = [{ w: 6, h: 4 }, { w: 4, h: 8 }];

function manifest(version: string, minSizes = sizes): PackageManifest {
  const v = validateManifest({
    schema: 1, id: 'alpha', name: 'Alpha', version, description: 'A', author: 'Bosun',
    widgets: [{ type: 'alpha_w', display_name: 'Alpha', default_size: { w: 8, h: 6 }, min_sizes: minSizes }],
  });
  if (!v.ok) throw new Error(v.error);
  return v.value;
}

function schema(): any {
  const db = new DatabaseSync!(':memory:');
  db.exec('PRAGMA foreign_keys = OFF');
  for (const migration of MIGRATIONS) for (const statement of migration.statements) db.exec(statement);
  return db;
}

function installStatement(): { sql: string; params?: unknown[] } {
  const stmt = h.statements.find(s => /INSERT INTO custom_widgets/.test(s.sql));
  if (!stmt) throw new Error('no custom_widgets insert was generated');
  return stmt;
}

beforeEach(() => {
  h.statements.length = 0;
  h.existing = null;
});

describeIfSqlite('package installs with widget-level min_sizes', () => {
  it('stores a non-null min_size that the NOT NULL column accepts', async () => {
    const db = schema();
    const columns = db.prepare('PRAGMA table_info(custom_widgets)').all() as { name: string; notnull: number }[];
    const column = columns.find(c => c.name === 'min_size');
    expect(column).toBeTruthy();
    expect(column!.notnull).toBe(1);

    await installPackage({ manifest: manifest('1.0.0'), files: {}, source: 'upload' });
    const stmt = installStatement();
    expect(stmt.params?.[7]).toBe('{"w":4,"h":4}');
    expect(stmt.params?.[8]).toBe(JSON.stringify(sizes));

    db.prepare(stmt.sql).run(...(stmt.params as never[]));
    expect(db.prepare('SELECT min_size, min_sizes FROM custom_widgets WHERE type = ?').get('alpha_w')).toEqual({
      min_size: '{"w":4,"h":4}',
      min_sizes: JSON.stringify(sizes),
    });
  });

  it('keeps the fallback on the ON CONFLICT upgrade path', async () => {
    const db = schema();
    await installPackage({ manifest: manifest('1.0.0'), files: {}, source: 'upload' });
    db.prepare(installStatement().sql).run(...(installStatement().params as never[]));

    const previous = manifest('1.0.0');
    h.existing = {
      id: 'alpha', name: 'Alpha', version: '1.0.0', description: 'A', author: 'Bosun', source: 'upload',
      source_ref: null, source_repo: null, manifest: JSON.stringify(manifestToJson(previous)), files: '{}',
      installed_at: '2026-01-01', updated_at: '2026-01-01',
    };
    h.statements.length = 0;
    const nextSizes = [{ w: 8, h: 4 }, { w: 4, h: 10 }];
    await installPackage({ manifest: manifest('1.1.0', nextSizes), files: {}, source: 'upload' });

    const stmt = installStatement();
    expect(stmt.params?.[7]).toBe('{"w":4,"h":4}');
    expect(stmt.params?.[8]).toBe(JSON.stringify(nextSizes));
    db.prepare(stmt.sql).run(...(stmt.params as never[]));

    expect(db.prepare('SELECT min_size, min_sizes FROM custom_widgets WHERE type = ?').get('alpha_w')).toEqual({
      min_size: '{"w":4,"h":4}',
      min_sizes: JSON.stringify(nextSizes),
    });
  });
});
