/**
 * Reachability a widget package declares: a dataset that checks one URL and the two actions that stop and start the
 * container the URL depends on. Core never knows what a package does with them; it only runs the dataset on a timer
 * and calls the actions when the answer changes.
 *
 *   "reachability": { "check": "reachability_check", "start": "start", "stop": "stop", "target": "container" }
 *
 * `check` is a read-only dataset (no job, so a check every 30 s does not flood the job history). `start` and `stop`
 * are ordinary runnable actions aimed at one container. Pure (no I/O).
 */
import type { ActionSpec } from './spec';
import { fail, isObj, type Validated } from './spec-util';
import type { DatasetSpec } from './spec-screens';
import { fixedTargetKind } from './resources';

export type ReachabilityTarget = 'container';

export interface ReachabilitySpec {
  /** A dataset of this package: one row `{ container_state, ok, status, error, ms, resolved_via }`. */
  check: string;
  /** A runnable action of this package that starts the container. */
  start: string;
  /** A runnable action of this package that stops the container. */
  stop: string;
  /** What the actions act on (only containers for now). */
  target: ReachabilityTarget;
  /** The check dataset's parameter that names the container. */
  checkParam: string;
  /** The start/stop actions' parameter that names the container. */
  controlParam: string;
}

function runnable(action: ActionSpec | undefined): boolean {
  return !!action && (action.kind === 'script' || action.kind === 'command');
}

/** Validate the optional `reachability` block of a widget spec. */
export function validateReachability(
  raw: unknown,
  actions: ActionSpec[],
  datasets: Record<string, DatasetSpec>,
): Validated<ReachabilitySpec | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isObj(raw)) return fail('"reachability" must be an object');
  // `checkParam` and `controlParam` are derived below and written back with the stored manifest; a stored copy that
  // carries them must read back (they are recomputed, never trusted), or the installed package could not be loaded again.
  for (const k of Object.keys(raw)) {
    if (k !== 'check' && k !== 'start' && k !== 'stop' && k !== 'target' && k !== 'checkParam' && k !== 'controlParam') {
      return fail('"reachability" only knows "check", "start", "stop" and "target"');
    }
  }
  const check = typeof raw.check === 'string' ? raw.check : '';
  if (!(check in datasets)) return fail('reachability.check must name one of the widget\'s datasets');
  const ds = datasets[check];
  if (!ds.target || !('kind' in ds.target) || ds.target.kind !== 'container') {
    return fail('reachability.check must be a dataset that acts on one container (target.kind "container")');
  }
  const checkParam = ds.target.param;
  let controlParam = '';
  for (const field of ['start', 'stop'] as const) {
    const id = typeof raw[field] === 'string' ? raw[field] : '';
    const found = actions.find(a => a.id === id);
    if (!runnable(found)) return fail(`reachability.${field} must name one of the widget's runnable actions`);
    const t = found!.target;
    if (!t || (fixedTargetKind(t) !== 'container' && !('byKind' in t))) {
      return fail(`reachability.${field} must be an action that acts on one container (target.kind "container")`);
    }
    if (controlParam && t.param !== controlParam) {
      return fail(`reachability.${field} must use the same container parameter as the other action ("${controlParam}")`);
    }
    controlParam = t.param;
  }
  const target = raw.target ?? 'container';
  if (target !== 'container') return fail('reachability.target must be "container"');
  return { ok: true, value: { check, start: String(raw.start), stop: String(raw.stop), target, checkParam, controlParam } };
}
