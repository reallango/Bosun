/**
 * The one live-view manager of this Node.js process. Every viewer of the same camera on this node shares its single host
 * process; a fresh one starts only after the last viewer has been gone for ten seconds.
 */
import { CameraLive, type LiveOpener } from './live';
import { openCameraFrames } from './stream';

const g = globalThis as unknown as { __bosunCameraLive?: CameraLive };

const opener: LiveOpener = (target, opts) => openCameraFrames(target.serverId, target, {
  intervalMs: opts.intervalMs,
  count: opts.count,
  onFrame: (frame) => opts.onFrame(frame),
  onEnd: (error) => opts.onEnd?.(error),
  ...(opts.signal ? { signal: opts.signal } : {}),
});

export function cameraLive(): CameraLive {
  if (!g.__bosunCameraLive) g.__bosunCameraLive = new CameraLive({ open: opener });
  return g.__bosunCameraLive;
}
