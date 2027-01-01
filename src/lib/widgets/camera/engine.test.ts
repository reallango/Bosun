import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The cluster: only the leader keeps pictures. A follower must stop whatever it was recording and start nothing new, and a
 * database read that fails must not stop cameras that are already recording.
 */
const h = vi.hoisted(() => ({
  leader: true,
  targets: [] as unknown[],
  loadFails: false,
  setTargets: [] as unknown[][],
  ticks: 0,
  stops: [] as string[],
}));

vi.mock('@/lib/cluster/leader', () => ({ isLeader: async () => h.leader }));
vi.mock('./targets', () => ({
  loadCameraTargets: async () => {
    if (h.loadFails) throw new Error('database unavailable');
    return h.targets;
  },
}));
vi.mock('./pictures', () => ({ pictureStore: () => ({}) }));
vi.mock('./stream', () => ({ openCameraFrames: async () => ({ stop: async () => undefined, done: Promise.resolve() }) }));
vi.mock('./recorder', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./recorder')>();
  class FakeRecorder {
    setTargets(t: unknown[]) { h.setTargets.push(t); }
    async tick() { h.ticks += 1; }
    stopAll(reason: string) { h.stops.push(reason); }
  }
  return { ...actual, CameraRecorder: FakeRecorder };
});

import { cameraEngineTick, cameraRecorder, stopCameraEngine } from './engine';

beforeEach(() => {
  h.leader = true;
  h.targets = [];
  h.loadFails = false;
  h.setTargets = [];
  h.ticks = 0;
  h.stops = [];
  // The recorder is cached on globalThis between tests; a fresh module registry per test is not enough.
  (globalThis as unknown as { __bosunCameraRecorder?: unknown }).__bosunCameraRecorder = undefined;
  (globalThis as unknown as { __bosunCameraEngine?: unknown }).__bosunCameraEngine = undefined;
});

describe('the camera engine: one place records', () => {
  it('records on the leader', async () => {
    h.targets = [{ key: 'k1', record: true }];
    await cameraEngineTick();
    expect(h.setTargets).toEqual([h.targets]);
    expect(h.ticks).toBe(1);
    expect(h.stops).toEqual([]);
  });

  it('stops everything and starts nothing on a node that is not the leader', async () => {
    h.leader = false;
    h.targets = [{ key: 'k1', record: true }];
    await cameraEngineTick();
    expect(h.stops).toEqual(['this node is not the leader']);
    expect(h.setTargets).toEqual([]);
    expect(h.ticks).toBe(0);
  });

  it('keeps what is recording when the cameras cannot be read right now', async () => {
    h.loadFails = true;
    await cameraEngineTick();
    // A database hiccup is not a deleted widget: no new list is handed over, and the cameras keep recording.
    expect(h.setTargets).toEqual([]);
    expect(h.ticks).toBe(1);
    expect(h.stops).toEqual([]);
  });

  it('hands over an empty list when nothing should record any more', async () => {
    h.targets = [];
    await cameraEngineTick();
    expect(h.setTargets).toEqual([[]]);
    expect(h.ticks).toBe(1);
  });
});

describe('the camera engine: the process-wide recorder', () => {
  it('is one object for the whole Node process', () => {
    const a = cameraRecorder();
    const b = cameraRecorder();
    expect(a).toBe(b);
  });

  it('stops every recorder when Bosun shuts down', () => {
    cameraRecorder();
    stopCameraEngine();
    expect(h.stops).toContain('stopping');
  });
});
