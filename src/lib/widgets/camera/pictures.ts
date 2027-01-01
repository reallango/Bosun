/**
 * The pictures of a widget camera (level 36) for everything outside the recorder: a fresh one taken now, the newest one,
 * the kept history. The store decides where files live (store.js); this module only turns a plan entry into a picture and
 * back, and gives every answer the same headers, so no route (and no tool) can serve a picture as anything but a picture.
 */
import { PictureStore, defaultRoot } from './store';
import { openCameraFrames, LIVE_INTERVAL_MS, type CameraStream } from './stream';
import { imageTypeOf } from './frames';
import type { CameraTarget } from './recorder';

const g = globalThis as unknown as { __bosunCameraStore?: PictureStore };

/** The one store of this process. */
export function pictureStore(): PictureStore {
  if (!g.__bosunCameraStore) g.__bosunCameraStore = new PictureStore({ root: defaultRoot() });
  return g.__bosunCameraStore;
}

/** How long a fresh picture may take before the host is considered unable to provide one. */
export const FRESH_TIMEOUT_MS = 20_000;

export interface Picture {
  bytes: Buffer;
  type: string;
  at: number;
}

export class PictureError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 502, code = 'CAMERA_PICTURE_FAILED') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Take one picture now: the camera's script is started with `count` 1, the first complete frame is used, and the process
 * is stopped again (the launcher would end it anyway once its count is reached). The picture becomes the newest one.
 */
export async function takePicture(target: CameraTarget, opts: { timeoutMs?: number } = {}): Promise<Picture> {
  const timeoutMs = opts.timeoutMs ?? FRESH_TIMEOUT_MS;
  let stream: CameraStream | null = null;
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const frame = await new Promise<{ bytes: Buffer; type: string }>((resolve, reject) => {
      timer = setTimeout(() => reject(new PictureError('The camera did not send a picture in time', 504, 'CAMERA_TIMEOUT')), Math.max(1_000, timeoutMs));
      void openCameraFrames(target.serverId, target, {
        intervalMs: LIVE_INTERVAL_MS,
        count: 1,
        onFrame: (f) => resolve(f),
        onEnd: (error) => reject(new PictureError(error ? error.message : 'The camera stopped without a picture', 502, 'CAMERA_ENDED')),
      }).then((opened) => {
        stream = opened;
        // The picture arrived before the stream handle did: stop what was just opened.
        if (done) void opened.stop().catch(() => undefined);
      }, (err) => reject(err instanceof Error ? err : new PictureError(String(err))));
    });
    if (!imageTypeOf(frame.bytes) || imageTypeOf(frame.bytes) !== frame.type) {
      throw new PictureError('The camera sent something that is not a picture', 502, 'NOT_A_PICTURE');
    }
    const at = Date.now();
    pictureStore().writeLatest(String(target.key), frame, at);
    return { bytes: frame.bytes, type: frame.type, at };
  } finally {
    done = true;
    if (timer) clearTimeout(timer);
    const open = stream as CameraStream | null;
    if (open) void open.stop().catch(() => undefined);
  }
}

/** The newest picture of this camera on this node, or null when there is none here. */
export function latestPicture(target: CameraTarget): Picture | null {
  const hit = pictureStore().readLatest(String(target.key));
  return hit ? { bytes: hit.bytes, type: hit.type, at: hit.at } : null;
}

export function historyOf(target: CameraTarget) {
  return pictureStore().listHistory(String(target.key));
}

export function keptPicture(target: CameraTarget, id: string): Picture | null {
  const hit = pictureStore().readHistory(String(target.key), id);
  return hit ? { bytes: hit.bytes, type: hit.type, at: hit.at } : null;
}

/** Why history cannot be kept on this node (a nearly full volume), or null. */
export function historyProblem(): string | null {
  return pictureStore().historyProblem();
}

/**
 * The headers every picture answer carries. The type is ours, taken from the bytes; nothing from the host reaches a
 * header. `nosniff` and a policy that forbids everything stop a picture from ever being treated as anything else.
 */
export function pictureHeaders(type: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store, max-age=0',
    ...extra,
  };
}
