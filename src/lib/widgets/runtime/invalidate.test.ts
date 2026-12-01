import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  memory: vi.fn(),
  stored: vi.fn(async () => undefined),
  memoryServer: vi.fn(),
  storedServer: vi.fn(async () => undefined),
  execute: vi.fn(async () => undefined),
}));

vi.mock('./dataset-memory-cache', () => ({
  invalidateDatasetCache: calls.memory,
  invalidateServerDatasetCache: calls.memoryServer,
}));
vi.mock('./dataset-cache', () => ({
  invalidateStoredDatasets: calls.stored,
  invalidateStoredServerDatasets: calls.storedServer,
}));
vi.mock('@/lib/db/rqlite-client', () => ({ rqlite: { execute: calls.execute } }));

import { invalidateActionDatasets, invalidateServerPackageData } from './invalidate';

beforeEach(() => {
  calls.memory.mockClear();
  calls.stored.mockClear();
  calls.stored.mockResolvedValue(undefined);
  calls.memoryServer.mockClear();
  calls.storedServer.mockClear();
  calls.storedServer.mockResolvedValue(undefined);
  calls.execute.mockClear();
  calls.execute.mockResolvedValue(undefined);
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

describe('dropping everything a reboot made stale', () => {
  it('drops the stored package sections, every screen dataset and the live results of that server', async () => {
    await invalidateServerPackageData('s1');
    expect(calls.memoryServer).toHaveBeenCalledWith('s1');
    expect(calls.storedServer).toHaveBeenCalledWith('s1');
    expect(calls.execute).toHaveBeenCalledWith(
      "DELETE FROM host_snapshots WHERE server_id = ? AND section LIKE 'pkg:%'",
      ['s1'],
    );
  });

  it('keeps going when one of the stores cannot be dropped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    calls.storedServer.mockRejectedValueOnce(new Error('database is down'));
    await expect(invalidateServerPackageData('s1')).resolves.toBeUndefined();
    expect(calls.memoryServer).toHaveBeenCalledWith('s1');
    expect(calls.execute).toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
