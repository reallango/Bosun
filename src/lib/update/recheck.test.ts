import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  forget: vi.fn(),
  record: vi.fn(async () => ({ server_id: 's1', container_id: 'c1', commit: 'abcdef1', at: 'now' })),
}));

vi.mock('@/lib/db/migrations', () => ({
  getConfig: async (key: string) => h.config[key] ?? null,
  setConfig: async (key: string, value: string) => { h.config[key] = value; },
}));
vi.mock('@/lib/network/node-host', () => ({ forgetDetectedNodeHost: h.forget }));
vi.mock('./nodes', () => ({ recordSelf: h.record }));

import { createRecheckWatcher, RECHECK_KEY, runLocalRecheck, writeRecheckRequest } from './recheck';

beforeEach(() => {
  h.config = {};
  h.forget.mockClear();
  h.record.mockClear().mockResolvedValue({ server_id: 's1', container_id: 'c1', commit: 'abcdef1', at: 'now' });
});

describe('the request marker every node watches', () => {
  it('is one small app_config row, so the page knows when the request started', async () => {
    const request = await writeRecheckRequest('alice');
    expect(request).toMatchObject({ by: 'alice', at: expect.any(String) });
    expect(JSON.parse(h.config[RECHECK_KEY])).toEqual(request);
  });

  it('makes another node look again once, and does no work while the marker is unchanged', async () => {
    let raw: string | null = 'one';
    const run = vi.fn(async () => undefined);
    const watcher = createRecheckWatcher(async () => raw, run);
    // The first read only remembers the value: a marker from before this process started never fires.
    expect(await watcher.poll()).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(await watcher.poll()).toBe(false);
    expect(run).not.toHaveBeenCalled();
    raw = 'two';
    expect(await watcher.poll()).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await watcher.poll()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    raw = null;
    expect(await watcher.poll()).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not repeat the marker this node wrote itself', async () => {
    let raw: string | null = null;
    const run = vi.fn(async () => undefined);
    const watcher = createRecheckWatcher(async () => raw, run);
    await watcher.poll();
    raw = 'mine';
    watcher.see(raw);
    expect(await watcher.poll()).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('says nothing and does nothing when the read fails', async () => {
    const run = vi.fn(async () => undefined);
    const watcher = createRecheckWatcher(async () => { throw new Error('no leader'); }, run);
    expect(await watcher.poll()).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('this node looking again now', () => {
  it('forgets the remembered miss, records itself, and signs in afresh', async () => {
    await runLocalRecheck();
    expect(h.forget).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledWith({ fresh: true, queue: true });
  });

  it('a click during a lookup runs one more after it; further clicks share that queued lookup', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    h.record
      .mockImplementationOnce(() => new Promise(resolve => {
        releaseFirst = () => resolve({ server_id: 's1', container_id: 'c1', commit: 'abcdef1', at: 'old' });
      }))
      .mockImplementationOnce(() => new Promise(resolve => {
        releaseSecond = () => resolve({ server_id: 's2', container_id: 'c2', commit: 'abcdef1', at: 'new' });
      }));
    const first = runLocalRecheck();
    const second = runLocalRecheck();
    const third = runLocalRecheck();
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(third).toBe(second);
    releaseFirst();
    const a = await first;
    while (h.record.mock.calls.length < 2) await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.record).toHaveBeenCalledTimes(2);
    releaseSecond();
    const b = await second;
    expect(a.server_id).toBe('s1');
    expect(b.server_id).toBe('s2');
    expect(h.record).toHaveBeenCalledTimes(2);
    // Once the queued lookup finished, a later click looks again.
    await runLocalRecheck();
    expect(h.record).toHaveBeenCalledTimes(3);
  });
});
