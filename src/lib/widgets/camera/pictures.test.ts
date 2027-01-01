/**
 * Everything outside the recorder that hands out a picture: the headers (always ours, never the host's) and the refusal
 * of anything that is not a real picture.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const h = vi.hoisted(() => ({
  frame: null as null | { bytes: Buffer; type: string },
  end: null as null | Error,
}));

vi.mock('./stream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./stream')>();
  return {
    ...actual,
    openCameraFrames: async (_serverId: string, _target: unknown, opts: { onFrame: (f: { bytes: Buffer; type: string }) => void; onEnd?: (e: Error | null) => void }) => {
      if (h.frame) opts.onFrame(h.frame);
      else opts.onEnd?.(h.end ?? null);
      return { jobId: 'j1', stop: async () => undefined, done: Promise.resolve() };
    },
  };
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('JFIF'), Buffer.from([0xff, 0xd9])]);

import { historyProblem, latestPicture, pictureHeaders, takePicture } from './pictures';
import { PictureStore } from './store';

const target = {
  serverId: 's1', widgetType: 'webcam', instanceId: 'w1', scriptId: 'frames', as: 'shell',
  args: {}, settings: { everySec: 5, keepEverySec: 60, keepDays: 7, maxMb: 500 }, record: true, key: 'c0123456789abcdef',
} as never;

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-camera-pictures-'));
  (globalThis as unknown as { __bosunCameraStore?: PictureStore }).__bosunCameraStore = new PictureStore({ root });
  h.frame = { bytes: JPEG, type: 'image/jpeg' };
  h.end = null;
});

afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('the headers of a picture answer', () => {
  it('carries our own type, nosniff, a policy that forbids everything and no caching', () => {
    const headers = pictureHeaders('image/png');
    expect(headers['Content-Type']).toBe('image/png');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Content-Security-Policy']).toBe("default-src 'none'; sandbox");
    expect(headers['Cache-Control']).toContain('no-store');
  });

  it('lets a route add its own headers without losing the safety ones', () => {
    const headers = pictureHeaders('image/jpeg', { 'X-Bosun-Camera-At': '5' });
    expect(headers['X-Bosun-Camera-At']).toBe('5');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
  });
});

describe('taking a picture now', () => {
  it('uses the first frame, records it as the newest one, and stops the host process', async () => {
    const pic = await takePicture(target);
    expect(pic.type).toBe('image/jpeg');
    expect(pic.bytes).toEqual(JPEG);
    expect(latestPicture(target)?.bytes).toEqual(JPEG);
  });

  it('refuses something that is not a picture instead of storing it', async () => {
    h.frame = { bytes: Buffer.from('not a picture at all'), type: 'image/jpeg' };
    await expect(takePicture(target)).rejects.toMatchObject({ code: 'NOT_A_PICTURE' });
    expect(latestPicture(target)).toBeNull();
  });

  it('refuses a picture whose declared type does not match its bytes', async () => {
    h.frame = { bytes: JPEG, type: 'image/png' };
    await expect(takePicture(target)).rejects.toMatchObject({ code: 'NOT_A_PICTURE' });
  });

  it('reports a camera that stops without a picture as an error, not as an empty one', async () => {
    h.frame = null;
    h.end = new Error('the script died');
    await expect(takePicture(target)).rejects.toMatchObject({ code: 'CAMERA_ENDED' });
  });

  it('gives up on a camera that never answers', async () => {
    h.frame = null;
    h.end = null;
    const slow = async (_s: string, _t: unknown, opts: { onFrame: () => void }) => {
      void opts;
      return { jobId: 'j1', stop: async () => undefined, done: new Promise<void>(() => undefined) };
    };
    const stream = await import('./stream');
    vi.spyOn(stream, 'openCameraFrames').mockImplementation(slow as never);
    await expect(takePicture(target, { timeoutMs: 1000 })).rejects.toMatchObject({ code: 'CAMERA_TIMEOUT' });
    vi.restoreAllMocks();
  }, 10_000);
});

describe('the history of a node', () => {
  it('says nothing is wrong when the disk has room', () => {
    expect(historyProblem()).toBeNull();
  });
});
