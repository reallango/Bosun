import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ query: vi.fn(), executeBatch: vi.fn(), audit: vi.fn() }));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: m.query, executeBatch: m.executeBatch },
  rowsToObjects: (result: { rows?: unknown[] }) => result.rows ?? [],
}));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: m.audit,
  AuditActions: { SECRET_UPDATE: 'secret.update' },
}));

import { deleteGroup } from './groups';

const batch = () => m.executeBatch.mock.calls[0]?.[0] as Array<{ sql: string; params?: unknown[] }>;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('deleteGroup and group-shared secrets', () => {
  it('returns false for an unknown group and changes nothing', async () => {
    m.query.mockResolvedValue({ values: [] });
    expect(await deleteGroup('missing')).toBe(false);
    expect(m.executeBatch).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('clears use_group_id in the same transaction and audits the count only', async () => {
    m.query.mockResolvedValue({ values: [['1']] });
    m.executeBatch.mockResolvedValue([
      { last_insert_id: '', rows_affected: 2 },
      { last_insert_id: '', rows_affected: 1 },
      { last_insert_id: '', rows_affected: 3 },
      { last_insert_id: '', rows_affected: 1 },
      { last_insert_id: '', rows_affected: 1 },
    ]);

    expect(await deleteGroup('g-lab')).toBe(true);

    expect(m.executeBatch).toHaveBeenCalledWith(expect.arrayContaining([
      { sql: 'UPDATE secrets SET use_group_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE use_group_id = ?', params: ['g-lab'] },
    ]), { transaction: true });
    expect(batch()[0].sql).toContain('UPDATE secrets SET use_group_id = NULL');
    expect(m.audit).toHaveBeenCalledTimes(1);
    expect(m.audit.mock.calls[0][0]).toMatchObject({ action: 'secret.update', status: 'success' });
    expect(JSON.parse(String(m.audit.mock.calls[0][0].details))).toEqual({ use_group_id: 'g-lab', secrets_unshared: 2 });
  });

  it('does not audit when no secret was shared with the group', async () => {
    m.query.mockResolvedValue({ values: [['1']] });
    m.executeBatch.mockResolvedValue([
      { last_insert_id: '', rows_affected: 0 },
      { last_insert_id: '', rows_affected: 1 },
      { last_insert_id: '', rows_affected: 0 },
      { last_insert_id: '', rows_affected: 0 },
      { last_insert_id: '', rows_affected: 1 },
    ]);

    expect(await deleteGroup('g-empty')).toBe(true);
    expect(m.audit).not.toHaveBeenCalled();
  });
});
