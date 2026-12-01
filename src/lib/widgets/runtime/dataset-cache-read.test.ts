import { describe, expect, it, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  query: vi.fn(),
  execute: vi.fn(async () => ({ last_insert_id: '', rows_affected: 1 })),
}));

vi.mock('@/lib/db/rqlite-client', () => ({ rqlite: { query: h.query, execute: h.execute } }));

import { invalidateStoredDatasets, readStoredDataset, readStoredDatasets } from './dataset-cache';

beforeEach(() => { h.query.mockReset(); h.execute.mockClear(); });

describe('reading stored screen datasets', () => {
  it('reads all rows for a screen in one local query', async () => {
    h.query.mockResolvedValue({ values: [['a', '{"x":1}', '2026-01-01T00:00:00.000Z'], ['b', '{"x":2}', '2026-01-02T00:00:00.000Z']] });
    const rows = await readStoredDatasets(['a', 'b']);
    expect(h.query).toHaveBeenCalledTimes(1);
    const [sql, params, options] = h.query.mock.calls[0];
    expect(sql).toContain('cache_key IN (?,?)');
    expect(params).toEqual(['a', 'b']);
    expect(options).toEqual({ level: 'none' });
    expect(rows.get('a')).toEqual({ data: { x: 1 }, collectedAt: '2026-01-01T00:00:00.000Z' });
    expect(rows.get('b')).toEqual({ data: { x: 2 }, collectedAt: '2026-01-02T00:00:00.000Z' });
  });

  it('does not query when there is nothing to read', async () => {
    expect(await readStoredDatasets([])).toEqual(new Map());
    expect(h.query).not.toHaveBeenCalled();
  });

  it('drops an unreadable row and keeps the others', async () => {
    h.query.mockResolvedValue({ values: [['a', 'not json', '2026-01-01T00:00:00.000Z'], ['b', '{"x":2}', '2026-01-02T00:00:00.000Z']] });
    const rows = await readStoredDatasets(['a', 'b']);
    expect(Array.from(rows.keys())).toEqual(['b']);
    expect(h.execute).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM screen_dataset_cache'), ['a']);
  });

  it('reads one stored row at the same local level', async () => {
    h.query.mockResolvedValue({ values: [['{"x":1}', '2026-01-01T00:00:00.000Z']] });
    expect(await readStoredDataset('a')).toEqual({ data: { x: 1 }, collectedAt: '2026-01-01T00:00:00.000Z' });
    expect(h.query.mock.calls[0][2]).toEqual({ level: 'none' });
  });

  it('drops every argument variant of the named datasets', async () => {
    await invalidateStoredDatasets('s1', 'docker', ['updates', 'summary']);
    expect(h.execute).toHaveBeenCalledWith(
      'DELETE FROM screen_dataset_cache WHERE server_id = ? AND widget_type = ? AND dataset_id IN (?,?)',
      ['s1', 'docker', 'updates', 'summary'],
    );
  });

  it('does nothing when there is nothing to drop', async () => {
    await invalidateStoredDatasets('s1', 'docker', []);
    expect(h.execute).not.toHaveBeenCalled();
  });
});
