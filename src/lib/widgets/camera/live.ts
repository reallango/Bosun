/**
 * The live view of a widget camera (level 36), on one node: every person watching the same camera shares ONE host
 * process, which starts with the first viewer and stops ten seconds after the last one left. A frame is offered to each
 * viewer as it arrives and a viewer that cannot keep up simply misses frames (the next one replaces the one it had), so a
 * slow connection never makes Bosun's memory grow.
 *
 * Nothing here knows what a widget or a camera is beyond the plan entry it is handed: the same rules serve every package.
 */
import type { Frame } from './frames';
import type { CameraTarget } from './recorder';

/** At most two frames a second. */
export const LIVE_INTERVAL_MS = 500;
/** The most people watching one camera on one node. */
export const LIVE_MAX_VIEWERS = 8;
/** How long the host process is kept after the last viewer left. */
export const LIVE_IDLE_STOP_MS = 10_000;
/** One connection lasts this long; the page then reconnects by itself while it is visible. */
export const LIVE_MAX_CONNECTION_MS = 15 * 60 * 1000;

export type LiveEnd = 'closed' | 'error' | 'denied' | 'stopped' | 'too-many' | 'expired';

/** What one viewer is given: frames as they arrive, and one end. */
export interface LiveViewer {
  deliver(frame: Frame): void;
  finish(reason: LiveEnd): void;
}

export interface LiveCameraStream {
  stop(): Promise<void>;
  done: Promise<void>;
}

export type LiveOpener = (target: CameraTarget, opts: {
  intervalMs: number; count: number;
  onFrame: (frame: Frame) => void;
  onEnd?: (error: Error | null) => void;
  signal?: AbortSignal;
}) => Promise<LiveCameraStream>;

interface Stream {
  key: string;
  target: CameraTarget;
  viewers: Set<LiveViewer>;
  stream: LiveCameraStream | null;
  starting: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  last: Frame | null;
  lastError: string | null;
  controller: AbortController | null;
}

export interface CameraLiveOptions {
  open: LiveOpener;
  intervalMs?: number;
  maxViewers?: number;
  idleStopMs?: number;
}

export class CameraLive {
  private readonly open: LiveOpener;
  private readonly intervalMs: number;
  private readonly maxViewers: number;
  private readonly idleStopMs: number;
  private readonly streams = new Map<string, Stream>();

  constructor(opts: CameraLiveOptions) {
    this.open = opts.open;
    this.intervalMs = opts.intervalMs ?? LIVE_INTERVAL_MS;
    this.maxViewers = opts.maxViewers ?? LIVE_MAX_VIEWERS;
    this.idleStopMs = opts.idleStopMs ?? LIVE_IDLE_STOP_MS;
  }

  /** The cameras with a host process on this node right now (for the health/status views and the tests). */
  activeKeys(): string[] {
    return [...this.streams.keys()];
  }

  viewers(key: string): number {
    return this.streams.get(key)?.viewers.size ?? 0;
  }

  /**
   * Start watching one camera. The viewer is refused (`too-many`) rather than growing an unbounded number of processes
   * or memory. Returns a handle that ends this one viewer.
   */
  watch(target: CameraTarget, viewer: LiveViewer): { close: () => void } {
    const key = String(target.key ?? '');
    if (!key) { viewer.finish('error'); return { close: () => undefined }; }
    let stream = this.streams.get(key);
    if (!stream) {
      stream = { key, target, viewers: new Set(), stream: null, starting: false, idleTimer: null, last: null, lastError: null, controller: null };
      this.streams.set(key, stream);
    }
    if (stream.viewers.size >= this.maxViewers) {
      viewer.finish('too-many');
      if (!stream.viewers.size) this.scheduleIdle(stream);
      return { close: () => undefined };
    }
    if (stream.idleTimer) { clearTimeout(stream.idleTimer); stream.idleTimer = null; }
    stream.viewers.add(viewer);
    // A new viewer sees the last frame at once instead of waiting for the next one.
    if (stream.last) { try { viewer.deliver(stream.last); } catch { /* ignore */ } }
    if (!stream.stream && !stream.starting) void this.start(stream);

    let closed = false;
    return {
      close: () => {
        if (closed) return;
        closed = true;
        this.leave(stream!, viewer);
      },
    };
  }

  /** Stop every host process (this node is no longer the leader, or Bosun is shutting down). */
  stopAll(reason: LiveEnd = 'stopped'): void {
    for (const stream of [...this.streams.values()]) this.stopStream(stream, reason);
  }

  private leave(stream: Stream, viewer: LiveViewer): void {
    if (!stream.viewers.delete(viewer)) return;
    try { viewer.finish('closed'); } catch { /* ignore */ }
    if (stream.viewers.size === 0) this.scheduleIdle(stream);
  }

  private scheduleIdle(stream: Stream): void {
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    stream.idleTimer = setTimeout(() => {
      stream.idleTimer = null;
      if (stream.viewers.size) return;
      this.stopStream(stream, 'stopped');
    }, this.idleStopMs);
    // A camera that stopped must not keep the Node process alive on its own.
    if (typeof stream.idleTimer === 'object' && stream.idleTimer && 'unref' in stream.idleTimer) stream.idleTimer.unref();
  }

  private stopStream(stream: Stream, reason: LiveEnd): void {
    if (stream.idleTimer) { clearTimeout(stream.idleTimer); stream.idleTimer = null; }
    const viewers = [...stream.viewers];
    stream.viewers.clear();
    this.streams.delete(stream.key);
    const running = stream.stream;
    stream.stream = null;
    try { stream.controller?.abort(); } catch { /* ignore */ }
    if (running) void running.stop().catch(() => undefined);
    for (const viewer of viewers) { try { viewer.finish(reason); } catch { /* ignore */ } }
  }

  private async start(stream: Stream): Promise<void> {
    stream.starting = true;
    const controller = new AbortController();
    stream.controller = controller;
    try {
      const opened = await this.open(stream.target, {
        intervalMs: this.intervalMs,
        count: 0,
        signal: controller.signal,
        onFrame: (frame) => this.frame(stream, frame),
        onEnd: (error) => this.ended(stream, error),
      });
      if (this.streams.get(stream.key) !== stream) {
        // Every viewer left (or this node stopped) while the host was starting: nothing may be left running.
        void opened.stop().catch(() => undefined);
        return;
      }
      stream.stream = opened;
    } catch (err) {
      stream.lastError = err instanceof Error ? err.message : String(err);
      const viewers = [...stream.viewers];
      stream.viewers.clear();
      this.streams.delete(stream.key);
      for (const viewer of viewers) { try { viewer.finish('error'); } catch { /* ignore */ } }
    } finally {
      stream.starting = false;
    }
  }

  private frame(stream: Stream, frame: Frame): void {
    if (this.streams.get(stream.key) !== stream) return;
    stream.last = frame;
    for (const viewer of stream.viewers) {
      try { viewer.deliver(frame); } catch { /* a faulty viewer must not stop the others */ }
    }
  }

  private ended(stream: Stream, error: Error | null): void {
    if (this.streams.get(stream.key) !== stream) return;
    stream.lastError = error ? error.message : stream.lastError;
    this.stopStream(stream, 'error');
  }
}
