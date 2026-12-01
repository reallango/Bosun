import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ memory: vi.fn(), stored: vi.fn(async () => undefined) }));

vi.mock('./dataset-memory-cache', () => ({ invalidateDatasetCache: calls.memory }));
vi.mock('./dataset-cache', () => ({ invalidateStoredDatasets: calls.stored }));

import { invalidateActionDatasets } from './invalidate';

beforeEach(() => {
  calls.memory.mockClear();
  calls.stored.mockClear();
  calls.stored.mockResolvedValue(undefined);
});

describe('dropping the datasets an action made stale', () => {
  it('drops both the live and the stored result', async () => {
    await invalidateActionDatasets('s1', 'docker', { id: 'update', invalidates: ['updates', 'summary'] });
    expect(calls.memory).toHaveBeenCalledWith('s1', 'docker', ['updates', 'summary']);
    expect(calls.stored).toHaveBeenCalledWith('s1', 'docker', ['updates', 'summary']);
  });

  it('does nothing when the action names no dataset', async () => {
    await invalidateActionDatasets('s1', 'docker', { id: 'restart' });
    expect(calls.memory).not.toHaveBeenCalled();
    expect(calls.stored).not.toHaveBeenCalled();
  });

  it('still drops the live result when the stored copy cannot be dropped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.stored.mockRejectedValueOnce(new Error('database is down'));
    await expect(invalidateActionDatasets('s1', 'docker', { id: 'update', invalidates: ['updates'] })).resolves.toBeUndefined();
    expect(calls.memory).toHaveBeenCalledWith('s1', 'docker', ['updates']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
