/**
 * The host side of a widget camera (level 36): one long-running, read-only package script whose stdout is a series of
 * `BOSUN-FRAME <bytes> <type>` headers followed by exactly that many bytes of a picture (see frames.js).
 *
 * Everything the script is asked for comes from the widget's stored settings (`target.args`) plus the two values core
 * owns: `interval_ms` and `count` (0 = until stopped), and only when the package declares them as parameters. Nothing a
 * caller sends ever reaches the host.
 *
 * The script runs through the stream launcher, which keeps the channel's input free and records the script's process id:
 * a stop signals the channel and cancels the process group, and the launcher's own loop ends the script when the channel
 * closes, so a Bosun that dies leaves nothing running on the host.
 */
import crypto from 'crypto';
import { findAdapter } from '@/lib/os/registry';
import { platformOrDefault, type PlatformId } from '@/lib/os/platforms';
import { buildStreamInvocation, validateParamValues } from '@/lib/widgets/runtime/script-run';
import { loadServer } from '@/lib/widgets/runtime/execute';
import { openStreamSession, type StreamSession } from '@/lib/ssh/stream';
import { FrameParser, MAX_FRAME_BYTES } from './frames';
import type { CameraTarget } from './recorder';

export class CameraError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'CAMERA_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The camera can never be watched: the package does not hold the script for this host, or the host is not reachable. */
export class CameraUnavailable extends CameraError {
  constructor(message: string, status = 409, code = 'CAMERA_UNAVAILABLE') {
    super(message, status, code);
    this.name = 'CameraUnavailable';
  }
}

/** The rate the live view asks for at most: two frames a second. */
export const LIVE_INTERVAL_MS = 500;
/** The most bytes one frame may be. */
export const MAX_CAMERA_FRAME_BYTES = MAX_FRAME_BYTES;
/** How long the host may stay silent before the channel is considered dead. Frames come far more often than this. */
const IDLE_TIMEOUT_MS = 60_000;

export interface CameraStream {
  /** The process id the launcher records, for logs and tests. */
  jobId: string;
  stop(): Promise<void>;
  /** Resolves when the host process ended (however it ended). Never rejects. */
  done: Promise<void>;
}

export interface OpenCameraOptions {
  /** The rate to ask for, in milliseconds (clamped to what the package declares). */
  intervalMs: number;
  /** 0 = until stopped. */
  count: number;
  /** Called for every complete, valid frame. A frame that is not a real picture never reaches it. */
  onFrame: (frame: { bytes: Buffer; type: string }) => void;
  /** Called once when the host process ends. `error` is null when the script simply exited. */
  onEnd?: (error: Error | null) => void;
  signal?: AbortSignal;
}

const SERVERS = new Map<string, PlatformId>();

async function platformOf(serverId: string): Promise<PlatformId> {
  const hit = SERVERS.get(serverId);
  if (hit) return hit;
  const server = await loadServer(serverId).catch(() => null);
  if (!server) throw new CameraUnavailable('Server not found', 404, 'NOT_FOUND');
  SERVERS.set(serverId, server.platform);
  return server.platform;
}

/** The parameter values of one run: the package's own arguments plus the two values core owns, clamped to the declaration. */
export function cameraParamValues(target: Pick<CameraTarget, 'args' | 'params'>, intervalMs: number, count: number): Record<string, unknown> {
  const params = target.params ?? {};
  const values: Record<string, unknown> = { ...(target.args ?? {}) };
  const core: Record<string, number> = { interval_ms: intervalMs, count };
  for (const [name, wanted] of Object.entries(core)) {
    const spec = params[name] as { min?: number; max?: number } | undefined;
    if (!spec) continue;
    const min = typeof spec.min === 'number' ? spec.min : undefined;
    const max = typeof spec.max === 'number' ? spec.max : undefined;
    values[name] = Math.max(min ?? 0, Math.min(max ?? Number.MAX_SAFE_INTEGER, Math.round(wanted)));
  }
  return values;
}

/**
 * Start the camera's script on its host and hand every frame to `onFrame` until it ends or `stop()` is called.
 * Throws `CameraUnavailable` when the package cannot run there (no script for that OS, no host, parameters the host
 * would not accept) — the answers a route can still turn into a normal HTTP error.
 */
export async function openCameraFrames(serverId: string, target: CameraTarget, opts: OpenCameraOptions): Promise<CameraStream> {
  const platform = await platformOf(serverId);
  const adapter = findAdapter(platform);
  if (!adapter) throw new CameraUnavailable(`This camera is not available on ${platform} hosts`, 409, 'PLATFORM_UNSUPPORTED');
  const text = target.texts?.[platform];
  if (!text) throw new CameraUnavailable(`This camera is not available on ${adapter.manifest.name} hosts`, 409, 'PLATFORM_UNSUPPORTED');
  if (!target.scriptId) throw new CameraUnavailable('This camera names no script', 409, 'CAMERA_UNAVAILABLE');

  let values: Record<string, string>;
  try {
    values = validateParamValues(target.params ?? {}, cameraParamValues(target, opts.intervalMs, opts.count), platform);
  } catch (err) {
    throw new CameraUnavailable(err instanceof Error ? err.message : 'The camera parameters are not valid', 400, 'INVALID_PARAMS');
  }

  const jobId = crypto.randomUUID();
  let invocation: { command: string; stdinPrefix?: Buffer };
  try {
    invocation = buildStreamInvocation(platform, text, values, {
      jobId, account: target.as || 'shell', stopWhenInputEnds: true,
    });
  } catch (err) {
    throw new CameraUnavailable(err instanceof Error ? err.message : 'The camera script could not be prepared', 500, 'CAMERA_PREPARE_FAILED');
  }

  let session: StreamSession;
  try {
    session = await openStreamSession(serverId, (target.as === 'service' ? 'service' : 'shell'), invocation.command, {
      platform, idleTimeoutMs: IDLE_TIMEOUT_MS, jobId, signal: opts.signal,
      ...(invocation.stdinPrefix ? { stdinPrefix: invocation.stdinPrefix, endStdinAfterPrefix: true } : {}),
    });
  } catch (err) {
    throw new CameraUnavailable(err instanceof Error ? err.message : 'The host did not start the camera', 502, 'CAMERA_OPEN_FAILED');
  }

  const parser = new FrameParser({ maxBytes: MAX_CAMERA_FRAME_BYTES });
  let ended = false;
  let error: Error | null = null;
  const finish = () => {
    if (ended) return;
    ended = true;
    try { opts.onEnd?.(error); } catch { /* a faulty listener must not break the stream */ }
  };
  session.stream.on('data', (chunk: Buffer) => {
    session.touch();
    let frames;
    try { frames = parser.push(chunk); } catch { return; }
    for (const frame of frames) {
      try { opts.onFrame(frame); } catch { /* ignore */ }
    }
  });
  session.stream.on('error', (err: Error) => { error = err; finish(); });
  session.stream.on('close', () => { finish(); });
  void session.done.then((end) => {
    if (!end.aborted && end.exitCode !== 0 && !end.timedOut) error = error ?? new Error('The camera stopped on the host');
    if (end.timedOut) error = error ?? new Error('The camera went quiet');
    finish();
  });

  return {
    jobId,
    done: session.done.then(() => undefined),
    stop: async () => { ended = true; await session.kill(); },
  };
}
