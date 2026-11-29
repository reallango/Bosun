/**
 * The reachability model: one pure decision per check, so the engine, the API and the tests agree.
 *
 * A gate keeps one container running only while its URL answers. The container is stopped after `fail_after`
 * consecutive failures and started again after `recover_after` consecutive successes, but only when the gate itself
 * stopped it. A check that could not run at all ("unknown") changes no counter and never acts.
 */
export interface GateConfig {
  url: string;
  /** Docker network to resolve names on; empty means every network the container is attached to. */
  network: string;
  interval_s: number;
  timeout_s: number;
  fail_after: number;
  recover_after: number;
  accept: string;
  enabled: boolean;
}

/** What the last check found, as the UI shows it. */
export interface GateLastResult {
  /** `ok`, `fail` (the URL answered with a status outside `accept`) or `unknown` (the check could not run). */
  kind: 'ok' | 'fail' | 'unknown';
  status: number | null;
  error: string | null;
  ms: number | null;
  container_state: string | null;
  resolved_via: string | null;
  at: string;
}

export interface GateState {
  consecutive_fail: number;
  consecutive_ok: number;
  last_checked_at: string | null;
  last_ok_at: string | null;
  last_result: GateLastResult | null;
  /** True when this gate stopped the container and is the only one that may start it again. */
  held: boolean;
  held_at: string | null;
  paused_reason: string | null;
}

export interface GateCheckResult {
  /** `false` when SSH, the script or Docker failed: the check itself did not run. */
  ran: boolean;
  container_state: string;
  ok: boolean;
  status: number | null;
  error: string | null;
  ms: number | null;
  resolved_via: string | null;
}

export type GateAction = 'none' | 'stop' | 'start';

/** How often the gate's own stop/start action failed in a row, and when the bell last heard about it. */
export interface ActionFailureState {
  action: string;
  count: number;
  noticed_at: string | null;
}

/**
 * The next consecutive action-failure count. A different action starts a new run; the notice is sent on the third
 * failure and then at most once a day per gate (UTC), so a broken gate cannot ring on every check.
 */
export function nextActionFailure(previous: ActionFailureState, action: 'stop' | 'start', at: string): ActionFailureState & { notify: boolean } {
  const count = previous.action === action ? previous.count + 1 : 1;
  const today = at.slice(0, 10);
  const notify = count >= 3 && previous.noticed_at?.slice(0, 10) !== today;
  return {
    action,
    count,
    noticed_at: notify ? at : previous.noticed_at,
    notify,
  };
}

export interface GateDecision {
  action: GateAction;
  nextState: GateState;
  /** Why the action was taken, for the bell and the audit log. */
  reason: string | null;
}

export function emptyGateState(): GateState {
  return {
    consecutive_fail: 0, consecutive_ok: 0, last_checked_at: null, last_ok_at: null,
    last_result: null, held: false, held_at: null, paused_reason: null,
  };
}

/** Every status a range list (`200-399`, `200,204,301-399`) accepts. Invalid tokens match nothing. */
export function acceptsStatus(accept: string, status: number): boolean {
  if (!Number.isInteger(status) || status < 100 || status > 599) return false;
  for (const token of accept.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d{3})(?:-(\d{3}))?$/.exec(token);
    if (!m) continue;
    const low = Number(m[1]);
    const high = m[2] ? Number(m[2]) : low;
    if (low <= status && status <= high) return true;
  }
  return false;
}

export function isRunning(containerState: string): boolean {
  return containerState === 'running';
}

function describe(result: GateCheckResult, at: string): GateLastResult {
  const kind: GateLastResult['kind'] = !result.ran ? 'unknown' : result.ok ? 'ok' : 'fail';
  return {
    kind,
    status: result.status,
    error: result.error ? result.error.slice(0, 500) : null,
    ms: result.ms,
    container_state: result.container_state || null,
    resolved_via: result.resolved_via,
    at,
  };
}

/** The sentence the bell shows when the gate stops (or starts) a container. */
export function actionNotice(container: string, serverName: string, action: Exclude<GateAction, 'none'>, config: GateConfig, state: GateState): { title: string; message: string } {
  const verb = action === 'stop' ? 'stopped' : 'started';
  const why = action === 'stop'
    ? `${config.url} did not answer ${state.consecutive_fail} times`
    : `${config.url} answered ${state.consecutive_ok} times`;
  return {
    title: `${container} on ${serverName} ${verb}: ${why}`.slice(0, 200),
    message: `The reachability gate ${verb} ${container} on ${serverName}. ${why}.`.slice(0, 2000),
  };
}

/**
 * Decide what one check means.
 *
 * - An unknown result (the check could not run) updates only `last_checked_at` and `last_result`.
 * - A missing container is recorded; the counters and `held` stay as they are and nothing is started or stopped.
 * - A container started by hand while held is released from the gate (`held` false), then the normal rules apply.
 * - Failures only stop a running container the gate itself did not stop; successes only start a container it did stop.
 */
export function decideGate(state: GateState, result: GateCheckResult, config: GateConfig, now: Date = new Date()): GateDecision {
  const at = now.toISOString();
  const base: GateState = { ...state, last_checked_at: at, last_result: describe(result, at) };
  if (!config.enabled || !result.ran) return { action: 'none', nextState: base, reason: null };
  if (result.container_state === 'missing') return { action: 'none', nextState: base, reason: null };

  // Someone started the container by hand while the gate held it: they took over.
  let next: GateState = state.held && isRunning(result.container_state) ? { ...base, held: false, held_at: null } : base;
  const running = isRunning(result.container_state);
  const ok = result.ok && (result.status === null || acceptsStatus(config.accept, result.status));

  if (!ok) {
    const fails = next.consecutive_fail + 1;
    next = { ...next, consecutive_fail: fails, consecutive_ok: 0 };
    if (!next.held && running && fails >= config.fail_after) {
      next = { ...next, held: true, held_at: at };
      return {
        action: 'stop', nextState: next,
        reason: `${config.url} did not answer ${fails} times${result.status !== null ? ` (last status ${result.status})` : result.error ? ` (${result.error})` : ''}`,
      };
    }
    return { action: 'none', nextState: next, reason: null };
  }

  const okCount = next.consecutive_ok + 1;
  next = { ...next, consecutive_ok: okCount, consecutive_fail: 0, last_ok_at: at };
  if (next.held && okCount >= config.recover_after) {
    next = { ...next, held: false, held_at: null };
    return { action: 'start', nextState: next, reason: `${config.url} answered ${okCount} times` };
  }
  return { action: 'none', nextState: next, reason: null };
}

/** One `container_gates` row as rqlite returns it. */
export interface GateRow {
  id: string;
  server_id: string;
  widget_type: string;
  resource_kind: string;
  resource_name: string;
  url: string;
  network: string;
  interval_s: number;
  timeout_s: number;
  fail_after: number;
  recover_after: number;
  accept: string;
  enabled: number;
  consecutive_fail: number;
  consecutive_ok: number;
  last_checked_at: string | null;
  last_ok_at: string | null;
  last_result: string | null;
  held: number;
  held_at: string | null;
  paused_reason: string | null;
  action_fail_action: string;
  action_fail_count: number;
  action_fail_notice_at: string | null;
  created_by_type: 'user' | 'api_key';
  created_by_id: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
}

function num(v: unknown, fallback: number): number {
  return Number.isFinite(Number(v)) ? Number(v) : fallback;
}

export function parseLastResult(raw: unknown): GateLastResult | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const v = JSON.parse(raw) as GateLastResult;
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

export function gateConfigOf(row: GateRow): GateConfig {
  return {
    url: row.url,
    network: row.network ?? '',
    interval_s: num(row.interval_s, 30),
    timeout_s: num(row.timeout_s, 5),
    fail_after: num(row.fail_after, 3),
    recover_after: num(row.recover_after, 2),
    accept: row.accept || '200-399',
    enabled: row.enabled === 1,
  };
}

export function gateStateOf(row: GateRow): GateState {
  return {
    consecutive_fail: num(row.consecutive_fail, 0),
    consecutive_ok: num(row.consecutive_ok, 0),
    last_checked_at: row.last_checked_at ?? null,
    last_ok_at: row.last_ok_at ?? null,
    last_result: parseLastResult(row.last_result),
    held: row.held === 1,
    held_at: row.held_at ?? null,
    paused_reason: row.paused_reason ?? null,
  };
}

/** A check result from the dataset's one row. A missing `container_state` or a non-boolean `ok` is unreadable. */
export function checkResultOf(data: unknown): GateCheckResult | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  if (typeof row.container_state !== 'string' || typeof row.ok !== 'boolean') return null;
  const status = row.status === null || row.status === undefined ? null : Number(row.status);
  const ms = row.ms === null || row.ms === undefined ? null : Number(row.ms);
  return {
    ran: true,
    container_state: row.container_state,
    ok: row.ok,
    status: Number.isFinite(status) ? status : null,
    error: typeof row.error === 'string' ? row.error : null,
    ms: Number.isFinite(ms) ? ms : null,
    resolved_via: typeof row.resolved_via === 'string' ? row.resolved_via : null,
  };
}
