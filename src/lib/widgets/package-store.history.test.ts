import { describe, it, expect, vi, beforeEach } from 'vitest';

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

const manifest = (version: string): PackageManifest => {
  const v = validateManifest({
    schema: 1, id: 'alpha', name: 'Alpha', version, description: 'A', author: 'Bosun',
    widgets: [{ type: 'alpha_w', display_name: 'Alpha' }],
  });
  if (!v.ok) throw new Error(v.error);
  return v.value;
};

beforeEach(() => {
  h.statements.length = 0;
  const previous = manifest('1.0.0');
  h.existing = {
    id: 'alpha', name: 'Alpha', version: '1.0.0', description: 'A', author: 'Bosun', source: 'bundled', source_ref: null,
    manifest: JSON.stringify(manifestToJson(previous)), files: JSON.stringify({ 'script.sh': 'echo old' }),
    installed_at: '2026-01-01', updated_at: '2026-01-01',
  };
});

describe('installPackage keeps the version it replaces', () => {
  it('writes the previous manifest and files to the history in the install transaction', async () => {
    await installPackage({ manifest: manifest('1.1.0'), files: { 'script.sh': 'echo new' }, source: 'bundled' });

    const insert = h.statements.find(s => /INSERT INTO widget_package_history/.test(s.sql));
    expect(insert).toBeTruthy();
    expect(insert!.params?.[2]).toBe('1.0.0');
    expect(JSON.parse(String(insert!.params?.[3]))).toEqual(manifestToJson(manifest('1.0.0')));
    expect(JSON.parse(String(insert!.params?.[4]))).toEqual({ 'script.sh': 'echo old' });
    expect(insert!.params?.[5]).toBe('bundled');

    const prune = h.statements.find(s => /DELETE FROM widget_package_history[\s\S]*LIMIT/.test(s.sql));
    expect(prune).toBeTruthy();
    expect(prune!.sql).toMatch(/LIMIT 3/);
  });

  it('keeps widget instances: an upgrade or restore never deletes from widgets', async () => {
    await installPackage({ manifest: manifest('1.1.0'), files: {}, source: 'bundled' });
    expect(h.statements.some(s => /DELETE FROM widgets\b/.test(s.sql))).toBe(false);
    expect(h.statements.some(s => /INSERT INTO custom_widgets/.test(s.sql))).toBe(true);
  });

  it('saves no history on a first install', async () => {
    h.existing = null;
    await installPackage({ manifest: manifest('1.0.0'), files: {}, source: 'upload' });
    expect(h.statements.some(s => /widget_package_history/.test(s.sql))).toBe(false);
  });
});
