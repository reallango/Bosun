/**
 * "Check again" on Settings → Updates: one admin click asks every node to look again for the server its container runs
 * on, now, instead of waiting for its own 30-minute check.
 *
 * A node can only look for itself, and there is no general authenticated node-to-node channel (the join token is
 * one-time), so the serving node writes one small marker in app_config. Every node reads that row every few seconds
 * (a local read, no work when it is unchanged) and looks again only when its value changed. The serving node looks
 * again at once. A node on an older build does not read the marker, so the page reports it from its timeout.
 */
import { randomUUID } from 'crypto';
import { getConfig, setConfig } from '@/lib/db/migrations';
import { forgetDetectedNodeHost } from '@/lib/network/node-host';
import { recordSelf, type NodeRecord } from './nodes';

export const RECHECK_KEY = 'update.recheck.request';
export const RECHECK_CHECK_MS = 7_000;

export interface RecheckRequest {
  id: string;
  at: string;
  by: string;
}

export interface RecheckWatcher {
  /** Read the marker and look again when it changed. True when it ran a lookup. */
  poll(): Promise<boolean>;
  /** Remember a value this node wrote itself, so its own request is not repeated by the watcher. */
  see(raw: string | null): void;
}

const g = globalThis as unknown as {
  __bosunRecheck?: { timer: NodeJS.Timeout; watcher: RecheckWatcher };
  __bosunRecheckQueue?: { running?: Promise<NodeRecord>; queued?: Promise<NodeRecord> };
};

/** Write the marker every node watches for. Returns it so the page knows when the request started. */
export async function writeRecheckRequest(by: string): Promise<RecheckRequest> {
  const request: RecheckRequest = { id: randomUUID(), at: new Date().toISOString(), by };
  const raw = JSON.stringify(request);
  await setConfig(RECHECK_KEY, raw);
  g.__bosunRecheck?.watcher.see(raw);
  return request;
}

/**
 * Look again on this node, now. One lookup at a time: a click that arrives during a lookup queues one more after it,
 * because the running lookup may have signed in before the change the click was meant to pick up. Further clicks share
 * that queued lookup, so they cannot pile up SSH probes. The probes use a new SSH sign-in (see HostLookupOptions.fresh).
 */
export function runLocalRecheck(): Promise<NodeRecord> {
  const state = g.__bosunRecheckQueue ??= {};
  const lookup = async () => {
    forgetDetectedNodeHost();
    return await recordSelf({ fresh: true, queue: true });
  };
  if (!state.running) {
    const first = lookup().finally(() => { if (state.running === first) state.running = undefined; });
    state.running = first;
    return first;
  }
  if (state.queued) return state.queued;
  const queued = state.running.catch(() => undefined).then(() => {
    const next = lookup().finally(() => {
      if (state.running === next) state.running = undefined;
      if (state.queued === queued) state.queued = undefined;
    });
    state.running = next;
    return next;
  });
  state.queued = queued;
  return queued;
}

/**
 * The marker watcher. The first read only remembers the value, so a marker written before this process started (or a
 * read that failed) never fires a lookup: the node records itself at boot anyway.
 */
export function createRecheckWatcher(
  read: () => Promise<string | null> = () => getConfig(RECHECK_KEY),
  run: () => Promise<unknown> = runLocalRecheck,
): RecheckWatcher {
  let seen = false;
  let last: string | null = null;
  return {
    see(raw) { seen = true; last = raw; },
    async poll() {
      let raw: string | null;
      try { raw = await read(); } catch { return false; }
      if (!seen) { seen = true; last = raw; return false; }
      if (raw === last) return false;
      last = raw;
      if (!raw) return false;
      await run();
      return true;
    },
  };
}

/** Start the cheap periodic check once per process. */
export function startRecheckListener(): void {
  if (g.__bosunRecheck) return;
  const watcher = createRecheckWatcher();
  const tick = () => {
    void watcher.poll().catch(err => console.warn('[update] could not read the re-check marker:', err instanceof Error ? err.message : err));
  };
  const timer = setInterval(tick, RECHECK_CHECK_MS);
  timer.unref?.();
  g.__bosunRecheck = { timer, watcher };
  tick();
}
