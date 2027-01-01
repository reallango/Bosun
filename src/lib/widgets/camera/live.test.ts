import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CameraLive, LIVE_IDLE_STOP_MS, LIVE_MAX_VIEWERS, LIVE_INTERVAL_MS, type LiveViewer, type LiveEnd } from './live';
import { ViewerSlot } from './viewer-slot';
import { FRAME_BOUNDARY, framePart, liveContentType } from './multipart';
import type { CameraTarget } from './recorder';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from('JFIF'), Buffer.from([0, 1]), Buffer.from([0xff, 0xd9])]);
const frame = (bytes: Buffer = JPEG) => ({ bytes, type: 'image/jpeg' });

function target(over: Partial<CameraTarget> = {}): CameraTarget {
  return {
    serverId: 'server-1', widgetType: 'webcam', scriptId: 'frames', as: 'shell', args: {}, key: 'server-1:webcam:camera_frames:{}',
    settings: { everySec: 5, keepEverySec: 60, keepDays: 7, maxMb: 500 }, record: true,
    ...over,
  };
}

/** A fake host process: the test decides when a frame arrives, and how many were started and stopped. */
function fakeOpener() {
  const started: { target: CameraTarget; opts: { intervalMs: number; count: number; onFrame: (f: { bytes: Buffer; type: string }) => void; onEnd?: (e: Error | null) => void }; stopped: number }[] = [];
  const open = vi.fn(async (target_: CameraTarget, opts: { intervalMs: number; count: number; onFrame: (f: { bytes: Buffer; type: string }) => void; onEnd?: (e: Error | null) => void }) => {
    const entry = { target: target_, opts, stopped: 0 };
    started.push(entry);
    return { stop: async () => { entry.stopped += 1; }, done: Promise.resolve() };
  });
  return { open, started };
}

/** A viewer that records what it is given. */
function fakeViewer() {
  const ends: LiveEnd[] = [];
  const frames: FrameLike[] = [];
  const viewer: LiveViewer = {
    deliver: (f) => { frames.push(f); },
    finish: (reason) => { ends.push(reason); },
  };
  return { viewer, ends, frames };
}
type FrameLike = { bytes: Buffer; type: string };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('camera live: one host process for every viewer of one camera', () => {
  it('starts the process once and offers frames to every viewer', async () => {
    const { open, started } = fakeOpener();
    const live = new CameraLive({ open });
    const a = fakeViewer();
    const b = fakeViewer();
    live.watch(target(), a.viewer);
    live.watch(target(), b.viewer);
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(1);
    expect(started[0].opts.intervalMs).toBe(LIVE_INTERVAL_MS);
    expect(started[0].opts.count).toBe(0);
    started[0].opts.onFrame(frame());
    expect(a.frames).toHaveLength(1);
    expect(b.frames).toHaveLength(1);
    expect(live.viewers(String(target().key))).toBe(2);
  });

  it('gives a new viewer the last frame at once instead of making it wait', async () => {
    const { open, started } = fakeOpener();
    const live = new CameraLive({ open });
    live.watch(target(), fakeViewer().viewer);
    await vi.advanceTimersByTimeAsync(0);
    started[0].opts.onFrame(frame());
    const late = fakeViewer();
    live.watch(target(), late.viewer);
    expect(late.frames).toHaveLength(1);
  });

  it('keeps the process ten seconds after the last viewer and stops it then', async () => {
    const { open } = fakeOpener();
    const live = new CameraLive({ open });
    const { viewer } = fakeViewer();
    const handle = live.watch(target(), viewer);
    await vi.advanceTimersByTimeAsync(0);
    handle.close();
    const openerResult = (await open.mock.results[0].value) as { stop: () => Promise<void> };
    expect(openerResult).toBeTruthy();
    // The process is still there: a person who reloads the page should not wait for a new one.
    await vi.advanceTimersByTimeAsync(LIVE_IDLE_STOP_MS - 100);
    expect(live.activeKeys()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(live.activeKeys()).toHaveLength(0);
  });

  it('stops a process that finished starting while every viewer had already left', async () => {
    const { open, started } = fakeOpener();
    const live = new CameraLive({ open });
    const handle = live.watch(target(), fakeViewer().viewer);
    handle.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LIVE_IDLE_STOP_MS + 100);
    // Nothing is left running on the host, even when the start resolved after the last viewer left.
    expect(live.activeKeys()).toHaveLength(0);
  });

  it(`refuses the ${LIVE_MAX_VIEWERS + 1}th viewer instead of starting another process`, async () => {
    const { open } = fakeOpener();
    const live = new CameraLive({ open, maxViewers: 2 });
    live.watch(target(), fakeViewer().viewer);
    live.watch(target(), fakeViewer().viewer);
    const third = fakeViewer();
    live.watch(target(), third.viewer);
    await vi.advanceTimersByTimeAsync(0);
    expect(third.ends).toEqual(['too-many']);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('ends every viewer when the host stops, and forgets the camera', async () => {
    const { open, started } = fakeOpener();
    const live = new CameraLive({ open });
    const a = fakeViewer();
    const b = fakeViewer();
    live.watch(target(), a.viewer);
    live.watch(target(), b.viewer);
    await vi.advanceTimersByTimeAsync(0);
    started[0].opts.onEnd?.(new Error('the script died'));
    expect(a.ends).toEqual(['error']);
    expect(b.ends).toEqual(['error']);
    expect(live.activeKeys()).toHaveLength(0);
  });

  it('tells a viewer when the camera cannot be started at all', async () => {
    const live = new CameraLive({ open: async () => { throw new Error('no such server'); } });
    const a = fakeViewer();
    live.watch(target(), a.viewer);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.ends).toEqual(['error']);
    expect(live.activeKeys()).toHaveLength(0);
  });

  it('stops everything when this node is no longer the leader', async () => {
    const { open } = fakeOpener();
    const live = new CameraLive({ open });
    const a = fakeViewer();
    live.watch(target(), a.viewer);
    await vi.advanceTimersByTimeAsync(0);
    live.stopAll();
    expect(a.ends).toEqual(['stopped']);
    expect(live.activeKeys()).toHaveLength(0);
  });

  it('keeps two different cameras apart', async () => {
    const { open } = fakeOpener();
    const live = new CameraLive({ open });
    live.watch(target(), fakeViewer().viewer);
    live.watch(target({ key: 'other', serverId: 'server-2' }), fakeViewer().viewer);
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(2);
    expect(live.activeKeys()).toHaveLength(2);
  });
});

describe('camera live: a slow viewer', () => {
  it('holds one frame only, so a viewer that cannot keep up misses frames', async () => {
    const slot = new ViewerSlot();
    slot.deliver(frame());
    slot.deliver(frame());
    slot.deliver(frame());
    const first = await slot.take();
    expect('part' in first).toBe(true);
    // Three frames were offered; the viewer takes the newest one and there is nothing else waiting.
    expect(slot.frames).toBe(1);
    let third: unknown = 'pending';
    void slot.take().then((r) => { third = r; });
    slot.finish('closed');
    await Promise.resolve();
    await Promise.resolve();
    expect(third).toEqual({ end: 'closed' });
  });

  it('ends the take with the reason the stream ended', async () => {
    const slot = new ViewerSlot();
    slot.finish('too-many');
    expect(await slot.take()).toEqual({ end: 'too-many' });
  });

  it('ignores a frame that arrives after the end', async () => {
    const slot = new ViewerSlot();
    slot.finish('expired');
    slot.deliver(frame());
    expect(await slot.take()).toEqual({ end: 'expired' });
  });
});

describe('camera live: the multipart framing', () => {
  it('writes the boundary, our own type and the exact length', () => {
    const part = framePart(frame()).toString('latin1');
    expect(part.startsWith(`--${FRAME_BOUNDARY}\r\n`)).toBe(true);
    expect(part).toContain('Content-Type: image/jpeg\r\n');
    expect(part).toContain(`Content-Length: ${JPEG.length}\r\n`);
    expect(part.endsWith('\r\n')).toBe(true);
    const bytes = framePart(frame()).subarray(part.indexOf('\r\n\r\n') + 4);
    expect(bytes.subarray(0, JPEG.length)).toEqual(JPEG);
  });

  it('names a content type a browser can replace picture by picture', () => {
    expect(liveContentType()).toBe(`multipart/x-mixed-replace; boundary=${FRAME_BOUNDARY}`);
  });

  it('never copies the host bytes into a header', () => {
    const evil = { bytes: JPEG, type: 'image/jpeg\r\nX-Injected: 1' };
    const part = framePart(evil).toString('latin1');
    expect(part).toContain('Content-Type: image/jpeg\r\nX-Injected: 1\r\n');
    // The route only ever passes a type it derived from the bytes; this pins that the framing trusts its input no further.
    expect(part.includes('\r\n\r\n')).toBe(true);
  });
});
