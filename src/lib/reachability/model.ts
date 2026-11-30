/**
 * The reachability model: one pure decision per check, so the engine, the API and the tests agree.
 *
 * A gate keeps one resource running only while its URL answers. The resource is stopped after `fail_after`
 * consecutive failures and started again after `recover_after` consecutive successes, but only when the gate itself
 * stopped it. A check that could not run at all ("unknown") changes no counter and never acts.
 */
export type GateMode = 'all' | 'any';

export interface GateConfig {
  urls: string[];
  /** "all": every URL must answer; "any": one is enough. */
  mode: GateMode;
  /** Widget-specific parameters the package declared and the API validated; core only passes them on. */
  options: Record<string, string>;
  interval_s: number;
  timeout_s: number;
  fail_after: number;
  recover_after: number;
  accept: string;
  enabled: boolean;
}

/** One URL's answer in a gate evaluation. */
export interface GateUrlCheck {
  url: string;
  /** `false` when this URL's check could not run (SSH, script or host error). */
  ran: boolean;
  state: GateResourceState;
  ok: boolean;
  status: number | null;
  error: string | null;
  ms: number | null;
  detail: string | null;
}

/** What the last check found, as the UI shows it. */
export interface GateLastResult {
  /** `ok`, `fail` (the URL answered with a status outside `accept`) or `unknown` (the check could not run). */
  kind: 'ok' | 'fail' | 'unknown';
  status: number | null;
  error: string | null;
  ms: number | null;
  /** The state the package's `state.field` held. */
  state: string | null;
  /** Free text from the package (what it resolved the URL to, for example). */
  detail: string | null;
  /** Each URL's own answer, in the gate's order. */
  urls?: GateUrlCheck[];
  mode?: GateMode;
  at: string;
}

export interface GateState {
  consecutive_fail: number;
  consecutive_ok: number;
  last_checked_at: string | null;
  last_ok_at: string | null;
  last_result: GateLastResult | null;
  /** True when this gate stopped the resource and is the only one that may start it again. */
  held: boolean;
  held_at: string | null;
  paused_reason: string | null;
}

/** The three states core understands; a package maps its own values to them through `state.running`/`state.missing`. */
export type GateResourceState = 'running' | 'stopped' | 'missing';

export interface GateCheckResult {
  /** `false` when SSH, the script or the host failed: the check itself did not run. */
  ran: boolean;
  state: GateResourceState;
  ok: boolean;
  status: number | null;
  error: string | null;
  ms: number | null;
  detail: string | null;
  /** Each URL's own answer, in the gate's order. */
  urls?: GateUrlCheck[];
}

/** How a package's check row maps its state field to running and missing. */
export interface GateStateField {
  field: string;
  running: readonly string[];
  missing: readonly string[];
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

function describe(result: GateCheckResult, at: string): GateLastResult {
  const kind: GateLastResult['kind'] = !result.ran ? 'unknown' : result.ok ? 'ok' : 'fail';
  return {
    kind,
    status: result.status,
    error: result.error ? result.error.slice(0, 500) : null,
    ms: result.ms,
    state: result.state,
    detail: result.detail ? result.detail.slice(0, 500) : null,
    urls: result.urls,
    at,
  };
}

/** The sentence the bell shows when the gate stops (or starts) a resource. */
export function actionNotice(resource: string, serverName: string, action: Exclude<GateAction, 'none'>, config: GateConfig, state: GateState): { title: string; message: string } {
  const verb = action === 'stop' ? 'stopped' : 'started';
  const subject = config.urls.length === 1 ? config.urls[0] : `${config.urls.length} dependency URLs`;
  const why = action === 'stop'
    ? `${subject} did not answer ${state.consecutive_fail} times`
    : `${subject} answered ${state.consecutive_ok} times`;
  return {
    title: `${resource} on ${serverName} ${verb}: ${why}`.slice(0, 200),
    message: `The reachability gate ${verb} ${resource} on ${serverName}. ${why}.`.slice(0, 2000),
  };
}

/**
 * Decide what one check means.
 *
 * - An unknown result (the check could not run) updates only `last_checked_at` and `last_result`.
 * - A missing resource is recorded; the counters and `held` stay as they are and nothing is started or stopped.
 * - A resource started by hand while held is released from the gate (`held` false), then the normal rules apply.
 * - Failures only stop a running resource the gate itself did not stop; successes only start one it did stop.
 */
export function decideGate(state: GateState, result: GateCheckResult, config: GateConfig, now: Date = new Date()): GateDecision {
  const at = now.toISOString();
  const base: GateState = { ...state, last_checked_at: at, last_result: describe(result, at) };
  if (!config.enabled || !result.ran) return { action: 'none', nextState: base, reason: null };
  if (result.state === 'missing') return { action: 'none', nextState: base, reason: null };

  // Someone started the resource by hand while the gate held it: they took over.
  let next: GateState = state.held && result.state === 'running' ? { ...base, held: false, held_at: null } : base;
  const running = result.state === 'running';
  // Per-URL checks already applied `accept` in combineGateChecks; a single legacy result still needs it here.
  const ok = result.ok && ((result.urls?.length ?? 0) > 0 || result.status === null || acceptsStatus(config.accept, result.status));

  if (!ok) {
    const fails = next.consecutive_fail + 1;
    next = { ...next, consecutive_fail: fails, consecutive_ok: 0 };
    if (!next.held && running && fails >= config.fail_after) {
      next = { ...next, held: true, held_at: at };
      const down = (result.urls ?? []).filter(u => !u.ok).map(u => u.url);
      const subject = down.length === 1 ? down[0] : down.length > 1 ? `${down[0]} and ${down.length - 1} more` : (config.urls.length === 1 ? config.urls[0] : `${config.urls.length} dependency URLs`);
      return {
        action: 'stop', nextState: next,
        reason: `${subject} did not answer ${fails} times${result.status !== null ? ` (last status ${result.status})` : result.error ? ` (${result.error})` : ''}`,
      };
    }
    return { action: 'none', nextState: next, reason: null };
  }

  const okCount = next.consecutive_ok + 1;
  next = { ...next, consecutive_ok: okCount, consecutive_fail: 0, last_ok_at: at };
  if (next.held && okCount >= config.recover_after) {
    next = { ...next, held: false, held_at: null };
    const subject = config.urls.length === 1 ? config.urls[0] : `${config.urls.length} dependency URLs`;
    return { action: 'start', nextState: next, reason: `${subject} answered ${okCount} times` };
  }
  return { action: 'none', nextState: next, reason: null };
}

/** One `reachability_gates` row as rqlite returns it. */
export interface GateRow {
  id: string;
  server_id: string;
  widget_type: string;
  resource_kind: string;
  resource_name: string;
  url: string;
  /** JSON list of the URLs (migration 30); absent on a row read by an older node. */
  urls?: string | null;
  mode?: string | null;
  options: string | null;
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

/** The options object stored with a gate; anything unreadable is an empty object. */
export function parseOptions(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string')) as Record<string, string>;
  } catch {
    return {};
  }
}

/** The URL list of a row, from `urls` or (for a row written by an older node) its single `url`. */
export function parseUrls(raw: unknown, fallback: string | null | undefined): string[] {
  if (typeof raw === 'string' && raw) {
    try {
      const v = JSON.parse(raw) as unknown;
      if (Array.isArray(v)) {
        const urls = v.filter((u): u is string => typeof u === 'string' && u.trim() !== '');
        if (urls.length) return urls;
      }
    } catch { /* fall through to the old column */ }
  }
  return fallback ? [fallback] : [];
}

export function gateConfigOf(row: GateRow): GateConfig {
  return {
    urls: parseUrls(row.urls, row.url),
    mode: row.mode === 'any' ? 'any' : 'all',
    options: parseOptions(row.options),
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

/** One URL's check result from the dataset's row. A missing state field or a non-boolean `ok` is unreadable. */
export function checkResultOf(data: unknown, stateField: GateStateField, url = ''): GateUrlCheck | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  if (typeof row.ok !== 'boolean') return null;
  const raw = row[stateField.field];
  if (typeof raw !== 'string') return null;
  const state: GateResourceState = stateField.missing.includes(raw) ? 'missing' : stateField.running.includes(raw) ? 'running' : 'stopped';
  const status = row.status === null || row.status === undefined ? null : Number(row.status);
  const ms = row.ms === null || row.ms === undefined ? null : Number(row.ms);
  return {
    url,
    ran: true,
    state,
    ok: row.ok,
    status: Number.isFinite(status) ? status : null,
    error: typeof row.error === 'string' ? row.error : null,
    ms: Number.isFinite(ms) ? ms : null,
    detail: typeof row.detail === 'string' ? row.detail : null,
  };
}

/** A URL whose check could not run; it makes the whole evaluation unknown. */
export function unknownUrlCheck(url: string, error: string): GateUrlCheck {
  return { url, ran: false, state: 'stopped', ok: false, status: null, error, ms: null, detail: null };
}

/**
 * One gate evaluation from the answers of its URLs. The failure threshold counts evaluations, not individual URL
 * failures. `all` needs every URL; `any` needs one. If any URL's check could not run the evaluation is unknown.
 */
export function combineGateChecks(checks: GateUrlCheck[], mode: GateMode, accept = '200-399'): GateCheckResult {
  const urls = checks.map(c => ({ ...c, ok: c.ok && (c.status === null || acceptsStatus(accept, c.status)) }));
  const ran = urls.length > 0 && urls.every(c => c.ran);
  const state: GateResourceState = urls.some(c => c.state === 'missing') ? 'missing' : urls.some(c => c.state === 'running') ? 'running' : 'stopped';
  const ok = mode === 'all' ? urls.every(c => c.ran && c.ok) : urls.some(c => c.ran && c.ok);
  const bad = urls.find(c => c.ran && !c.ok) ?? urls.find(c => !c.ok) ?? null;
  const good = urls.find(c => c.ran && c.ok) ?? null;
  const representative = ok ? good : bad;
  const ms = urls.reduce((max, c) => (c.ms !== null && Number.isFinite(c.ms) ? Math.max(max, c.ms) : max), 0) || null;
  const okCount = urls.filter(c => c.ok).length;
  return {
    ran, state, ok,
    status: representative?.status ?? null,
    error: ok ? null : bad?.error ?? null,
    ms,
    detail: `${okCount}/${urls.length} answered`,
    urls,
  };
}
