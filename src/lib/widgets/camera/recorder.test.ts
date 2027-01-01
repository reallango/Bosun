import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PictureStore } from './store';
import { CameraRecorder, RETRY_BASE_MS, RETRY_MAX_MS, messageOf, type CameraTarget } from './recorder';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from('JFIF'), Buffer.from([0, 1]), Buffer.from([0xff, 0xd9])]);
const frame = (bytes: Buffer = JPEG) => ({ bytes, type: 'image/jpeg' });

function target(over: Partial<CameraTarget> = {}): CameraTarget {
  return {
    serverId: 'server-1', widgetType: 'webcam', scriptId: 'frames', as: 'shell', args: { url: 'http://cam' },
    settings: { everySec: 5, keepEverySec: 60, keepDays: 7, maxMb: 500 }, record: true,
    ...over,
  };
}

/** A fake host process: the test decides when it sends a frame or ends. */
function fakeOpener() {
  const opened: { key: string; target: CameraTarget; handlers: { frame: (f: { bytes: Buffer; type: string }, at?: number) => void; end: (err?: unknown) => void }; stopped: number }[] = [];
  const open = vi.fn(async (target_: CameraTarget, key: string, handlers: any) => {
    const entry = { key, target: target_, handlers, stopped: 0 };
    opened.push(entry);
    return { stop: () => { entry.stopped += 1; } };
  });
  return { open, opened };
}

let root: string;
let store: PictureStore;
let now: number;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-camera-rec-'));
  store = new PictureStore({ root });
  now = 1_700_000_000_000;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('camera recorder: one recorder per camera', () => {
  it('opens one host process, takes pictures and keeps the newest one', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    rec.setTargets([target()]);
    await rec.tick();
    expect(open).toHaveBeenCalledTimes(1);
    const key = opened[0].key;
    opened[0].handlers.frame(frame(), now);
    expect(store.readLatest(key)).not.toBeNull();
    expect(store.listHistory(key)).toHaveLength(1);
    expect(rec.status()[0].recording).toBe(true);
  });

  it('shares one process and one store between two widgets of the same camera', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    const a = target({ instanceId: 'w1' });
    const b = target({ instanceId: 'w2' });
    expect(a.key).toBeUndefined();
    rec.setTargets([a, b]);
    await rec.tick();
    // Both resolve to the same camera key, so the map holds one entry.
    expect(open).toHaveBeenCalledTimes(1);
    opened[0].handlers.frame(frame(), now);
    expect(store.listHistory(opened[0].key)).toHaveLength(1);
    rec.setTargets([b]);
    await rec.tick();
    expect(opened[0].stopped).toBe(0);
    expect(rec.status()).toHaveLength(1);
  });

  it('starts and stops with the widget data, closing the host process', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    rec.setTargets([target()]);
    await rec.tick();
    expect(opened[0].stopped).toBe(0);
    // `record.when` stopped holding: the recorder stops the process and keeps what it stored.
    rec.setTargets([target({ record: false })]);
    await rec.tick();
    expect(opened[0].stopped).toBe(1);
    expect(rec.status()).toEqual([]);
  });

  it('stops when the widget or its setting goes away', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    rec.setTargets([target()]);
    await rec.tick();
    rec.setTargets([]);
    await rec.tick();
    expect(opened[0].stopped).toBe(1);
  });

  it('restarts the process when the interval changes, so the new setting takes effect', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    rec.setTargets([target()]);
    await rec.tick();
    rec.setTargets([target({ settings: { everySec: 30, keepEverySec: 60, keepDays: 7, maxMb: 500 } })]);
    await rec.tick();
    expect(opened[0].stopped).toBe(1);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('keeps the newest picture always and a kept one at most every keepEverySec', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    rec.setTargets([target()]);
    await rec.tick();
    const key = opened[0].key;
    for (let i = 0; i < 20; i++) {
      now += 5_000;
      opened[0].handlers.frame(frame(), now);
    }
    // 100 seconds of pictures every 5 s = one kept picture per minute: the first one, then one at 60 s.
    expect(store.listHistory(key)).toHaveLength(2);
    expect(store.readLatest(key)).not.toBeNull();
  });
});

describe('camera recorder: a host that fails', () => {
  it('restarts with a growing pause after an error', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now, warn: () => {} });
    rec.setTargets([target()]);
    await rec.tick();
    opened[0].handlers.end(new Error('the camera did not answer'));
    expect(rec.status()[0].lastError).toContain('did not answer');
    // Not before the pause has passed.
    await rec.tick();
    expect(open).toHaveBeenCalledTimes(1);
    now += RETRY_BASE_MS;
    await rec.tick();
    expect(open).toHaveBeenCalledTimes(2);
    opened[1].handlers.end('again');
    now += RETRY_BASE_MS;
    await rec.tick();
    expect(open).toHaveBeenCalledTimes(2);
    now += RETRY_BASE_MS;
    await rec.tick();
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('gives up waiting longer and longer, at most 5 minutes', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now, warn: () => {} });
    rec.setTargets([target()]);
    await rec.tick();
    for (let i = 0; i < 12; i++) {
      opened[opened.length - 1].handlers.end('nope');
      // A pause past the ceiling always brings the next try.
      now += RETRY_MAX_MS;
      await rec.tick();
    }
    expect(open).toHaveBeenCalledTimes(13);
    expect(RETRY_MAX_MS).toBe(5 * 60 * 1000);
  });

  it('says a stream that ended as a retry, and never leaks host control characters', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now, warn: () => {} });
    rec.setTargets([target()]);
    await rec.tick();
    opened[0].handlers.end(new Error('camera \u001b[31mfailed\u0007 badly'));
    expect(rec.status()[0].lastError).toBe('camera [31mfailed badly');
    expect(messageOf(undefined)).toBe('the camera stream ended');
  });

  it('does nothing at all when a camera cannot even be opened, and retries later', async () => {
    const open = vi.fn(async () => { throw new Error('no route to host'); });
    const rec = new CameraRecorder({ store, open, now: () => now, warn: () => {} });
    rec.setTargets([target()]);
    await rec.tick();
    expect(rec.status()[0].recording).toBe(false);
    expect(rec.status()[0].lastError).toBe('no route to host');
    now += RETRY_BASE_MS;
    await rec.tick();
    expect(open).toHaveBeenCalledTimes(2);
  });
});

describe('camera recorder: a nearly full disk', () => {
  it('stops keeping history and says the reason', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    (store as unknown as { freeSpace: () => { free: number; total: number } }).freeSpace = () => ({ free: 10, total: 100 * 1024 * 1024 * 1024 });
    rec.setTargets([target()]);
    await rec.tick();
    opened[0].handlers.frame(frame(), now);
    now += 60_000;
    opened[0].handlers.frame(frame(), now);
    expect(store.listHistory(opened[0].key)).toHaveLength(0);
    // The newest picture is still there: `latest` never depends on the free space.
    expect(store.readLatest(opened[0].key)).not.toBeNull();
    expect(rec.status()[0].historyProblem).toContain('Keeping history stopped');
  });

  it('keeps history again once the disk has room', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    const free = { bytes: 10 };
    (store as unknown as { freeSpace: () => { free: number; total: number } }).freeSpace = () => ({ free: free.bytes, total: 100 * 1024 * 1024 * 1024 });
    rec.setTargets([target()]);
    await rec.tick();
    opened[0].handlers.frame(frame(), now);
    free.bytes = 90 * 1024 * 1024 * 1024;
    now += 60_000;
    opened[0].handlers.frame(frame(), now);
    expect(store.listHistory(opened[0].key)).toHaveLength(1);
  });
});

describe('camera recorder: cleaning up', () => {
  it('cleans at start and at least hourly, and removes the folders of cameras that are gone', async () => {
    const { open } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    const gone = 'cfffffffffffffffffffffffffffffff';
    store.writeLatest(gone, frame());
    const cleanup = vi.spyOn(store, 'cleanup');
    rec.setTargets([target()]);
    await rec.tick();
    expect(fs.existsSync(path.join(root, gone))).toBe(false);
    expect(cleanup).toHaveBeenCalledTimes(1);
    // Not again within the hour...
    now += 30 * 60_000;
    await rec.tick();
    expect(cleanup).toHaveBeenCalledTimes(1);
    // ...and again once it has passed.
    now += 31 * 60_000;
    await rec.tick();
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('stops every stream when this node stops being the leader', async () => {
    const { open, opened } = fakeOpener();
    const rec = new CameraRecorder({ store, open, now: () => now });
    rec.setTargets([target()]);
    await rec.tick();
    rec.stopAll('no longer the leader');
    expect(opened[0].stopped).toBe(1);
    expect(rec.cameraKeys()).toEqual([]);
  });
});
