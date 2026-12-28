import { beforeEach, describe, expect, it, vi } from 'vitest';

const executeBatch = vi.fn().mockResolvedValue(undefined);
vi.mock('./rqlite-client', () => ({
  rqlite: {
    executeBatch: (...a: unknown[]) => executeBatch(...a),
    query: vi.fn().mockResolvedValue({ results: [{ columns: [], values: [] }] }),
    // The restore path backs the database up before it writes, so a failure can be undone.
    backup: vi.fn().mockResolvedValue(new Uint8Array([1])),
    load: vi.fn(),
  },
  rowsToObjects: () => [],
}));
vi.mock('./migrations', async () => {
  const real = await vi.importActual<typeof import('./migrations')>('./migrations').catch(() => ({} as Record<string, unknown>));
  return { ...real, runMigrations: vi.fn(), EXPECTED_MIGRATIONS: ['39'] };
});
vi.mock('@/lib/auth/user-status', () => ({ invalidateUserStatus: vi.fn() }));
vi.mock('@/lib/auth/api-key-auth', () => ({ invalidateApiKeyCache: vi.fn() }));
vi.mock('@/lib/permissions/store', () => ({ invalidatePermissionCache: vi.fn() }));

import { importDatabase } from './backup';

const backup = (tables: Record<string, unknown[]>) => new TextEncoder().encode(JSON.stringify({
  meta: { format: 'json', formatVersion: 1, schemaVersion: '39', tables: Object.keys(tables) }, tables,
}));

describe('importDatabase replace with an empty table', () => {
  beforeEach(() => executeBatch.mockClear());

  it('empties a table the backup holds empty when replacing', async () => {
    const result = await importDatabase(backup({ permission_groups: [] }), { replace: true });
    expect(executeBatch).toHaveBeenCalledTimes(1);
    expect(executeBatch.mock.calls[0][0]).toEqual([{ sql: 'DELETE FROM permission_groups', params: [] }]);
    expect(result.counts.permission_groups).toBe(0);
  });

  it('leaves it alone when merging', async () => {
    await importDatabase(backup({ permission_groups: [] }), { replace: false });
    expect(executeBatch).not.toHaveBeenCalled();
  });

  it('leaves a table the backup does not list untouched', async () => {
    await importDatabase(backup({}), { replace: true });
    expect(executeBatch).not.toHaveBeenCalled();
  });
});
