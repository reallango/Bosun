/**
 * The camera recording engine (level 36): the cluster leader keeps the pictures of the widget cameras, in one place, the
 * way the poller is the one process that collects data.
 *
 * Every two seconds the leader works out which cameras should be recording (their `record.when` holds for a widget of
 * that camera) and hands the list to the one recorder; every camera gets ONE long-running package script, shared by
 * every widget that names the same camera on the same server. A node that is not the leader stops its recorders: only the
 * leader has the pictures, and the routes say so when they answer from a node that has none.
 */
import { isLeader } from '@/lib/cluster/leader';
import { CameraRecorder } from './recorder';
import { pictureStore } from './pictures';
import { openCameraFrames } from './stream';
import { loadCameraTargets } from './targets';

const TICK_MS = 2000;

const g = globalThis as unknown as {
  __bosunCameraRecorder?: CameraRecorder;
  __bosunCameraEngine?: { timer: ReturnType<typeof setInterval> | null; busy: boolean; leader: boolean };
};

/** The one recorder of this process. */
export function cameraRecorder(): CameraRecorder {
  if (!g.__bosunCameraRecorder) {
    g.__bosunCameraRecorder = new CameraRecorder({
      store: pictureStore(),
      open: (target, _key, handlers) => openCameraFrames(target.serverId, target, {
        // One frame every `everySec`; the process runs until it is stopped (`count` 0).
        intervalMs: Math.max(1000, target.settings.everySec * 1000),
        count: 0,
        onFrame: (frame) => handlers.frame(frame, Date.now()),
        onEnd: (error) => handlers.end(error ?? undefined),
      }).then((opened) => ({ stop: () => { void opened.stop().catch(() => undefined); } })),
      warn: (...args: unknown[]) => console.warn('[camera]', ...args),
    });
  }
  return g.__bosunCameraRecorder;
}

/** One pass: on the leader, find the cameras that should record and let the recorder start, stop and clean up. */
export async function cameraEngineTick(): Promise<void> {
  const recorder = cameraRecorder();
  if (!(await isLeader())) {
    recorder.stopAll('this node is not the leader');
    return;
  }
  const targets = await loadCameraTargets().catch((err) => {
    console.warn('[camera] reading the cameras failed:', err instanceof Error ? err.message : err);
    return null;
  });
  // A failed read must not stop what is already recording (a database hiccup is not a deleted widget).
  if (targets) recorder.setTargets(targets);
  await recorder.tick();
}

/** Start the engine once per Node.js process (see instrumentation.ts). */
export function startCameraEngine(): void {
  if (g.__bosunCameraEngine?.timer) return;
  const state: { timer: ReturnType<typeof setInterval> | null; busy: boolean; leader: boolean } = { timer: null, busy: false, leader: false };
  g.__bosunCameraEngine = state;
  state.timer = setInterval(() => {
    if (state.busy) return;
    state.busy = true;
    cameraEngineTick()
      .catch((err) => console.warn('[camera] tick failed:', err instanceof Error ? err.message : err))
      .finally(() => { state.busy = false; });
  }, TICK_MS);
  state.timer.unref?.();
}

/** Stop every recorder (tests, shutdown). */
export function stopCameraEngine(): void {
  const state = g.__bosunCameraEngine;
  if (state?.timer) clearInterval(state.timer);
  if (state) state.timer = null;
  cameraRecorder().stopAll('stopping');
}
