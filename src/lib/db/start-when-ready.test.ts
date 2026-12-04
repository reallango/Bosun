import { describe, expect, it, vi } from 'vitest';
import { startWhenDatabaseReady } from './start-when-ready';

describe('startWhenDatabaseReady', () => {
  it('starts once when the first initialisation works', async () => {
    const ensure = vi.fn().mockResolvedValue(undefined);
    const start = vi.fn().mockResolvedValue(undefined);
    const sleep = vi.fn().mockResolvedValue(undefined);
    await startWhenDatabaseReady(ensure, start, { sleep, log: () => {} });
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('keeps retrying after failures and then starts exactly once', async () => {
    const ensure = vi.fn()
      .mockRejectedValueOnce(new Error('no leader'))
      .mockRejectedValueOnce(new Error('no leader'))
      .mockResolvedValue(undefined);
    const start = vi.fn().mockResolvedValue(undefined);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();
    await startWhenDatabaseReady(ensure, start, { sleep, log });
    expect(ensure).toHaveBeenCalledTimes(3);
    expect(start).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map(c => c[0])).toEqual([5_000, 10_000]);
  });

  it('never starts while the database stays down, and caps the pause', async () => {
    let failures = 0;
    const ensure = vi.fn().mockImplementation(async () => {
      if (++failures <= 20) throw new Error('down');
    });
    const start = vi.fn().mockResolvedValue(undefined);
    const sleep = vi.fn().mockResolvedValue(undefined);
    await startWhenDatabaseReady(ensure, start, { sleep, log: () => {}, maxPauseMs: 30_000 });
    expect(Math.max(...sleep.mock.calls.map(c => c[0]))).toBe(30_000);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('propagates an error thrown by start', async () => {
    const ensure = vi.fn().mockResolvedValue(undefined);
    const start = vi.fn().mockRejectedValue(new Error('engine failed'));
    await expect(startWhenDatabaseReady(ensure, start, { sleep: async () => {}, log: () => {} })).rejects.toThrow('engine failed');
  });
});
