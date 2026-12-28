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
  it('forgets the remembered miss and records itself', async () => {
    await runLocalRecheck();
    expect(h.forget).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledTimes(1);
  });

  it('keeps one lookup at a time: a second click shares the one in progress', async () => {
    let release!: () => void;
    h.record.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ server_id: 's1', container_id: 'c1', commit: 'abcdef1', at: 'later' });
    }));
    const first = runLocalRecheck();
    const second = runLocalRecheck();
    expect(h.record).toHaveBeenCalledTimes(1);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(h.record).toHaveBeenCalledTimes(1);
    // Once it finished, a later click looks again.
    await runLocalRecheck();
    expect(h.record).toHaveBeenCalledTimes(2);
  });
});
