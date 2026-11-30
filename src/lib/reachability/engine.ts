/**
 * The reachability engine: the cluster leader checks the URLs gates watch and stops or starts their resources.
 *
 * Every 5 s the leader looks for gates whose interval has passed, claims each one with a compare-and-set on
 * `last_checked_at` (so two nodes, or two ticks, never check the same gate at once), and runs the widget package's
 * `reachability.check` dataset. The decision itself is pure (`decideGate`); this file only performs it, writes the
 * new state and calls the package's start/stop actions through `runWidgetAction`, so those are ordinary jobs with
 * audit and "started by".
 *
 * A run acts as the person or API key that created the gate: their principal is rebuilt and their permission for
 * the server and resource is checked again, together with the permissions of the check dataset and the actions.
 * If any of that is gone the gate pauses, with one bell notice.
 */
import type { TokenPayload } from '@/lib/auth/jwt';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { notify } from '@/lib/notifications/store';
import { hasPermission } from '@/lib/permissions/authorize';
import { requesterPayload } from '@/lib/access/requester';
import { gateLink } from './links';
import { loadDataset, loadWidgetSpec, type LoadedSpec } from '@/lib/widgets/runtime/execute';
import { runWidgetAction } from '@/lib/widgets/runtime/run-action';
import { resolveTarget } from '@/lib/widgets/runtime/resource-check';
import { fixedTargetKind, type ResourceTarget } from '@/lib/widgets/runtime/resources';
import type { ActionSpec } from '@/lib/widgets/runtime/spec';
import type { ReachabilitySettings, ReachabilitySpec } from '@/lib/widgets/runtime/spec-reachability';
import {
  actionNotice, checkResultOf, combineGateChecks, decideGate, gateConfigOf, gateStateOf, nextActionFailure, unknownUrlCheck,
  type ActionFailureState, type GateRow, type GateState, type GateUrlCheck,
} from './model';

const TICK_MS = 5_000;
const MAX_PARALLEL = 8;
const MAX_GATES_PER_TICK = 200;

interface ReachabilityUse {
  loaded: LoadedSpec;
  spec: ReachabilitySpec;
  checkPermission: string;
  startAction: ActionSpec;
  stopAction: ActionSpec;
  controlPermission: string;
  checkParam: string;
  controlParam: string;
  checkTarget: ResourceTarget;
}

const nowIso = () => new Date().toISOString();

async function isLeader(): Promise<boolean> {
  try {
    const s = await rqlite.getStatus();
    return s?.store?.raft?.state === 'Leader';
  } catch {
    return false;
  }
}

function reachabilityUse(loaded: LoadedSpec | null): ReachabilityUse | null {
  const spec = loaded?.spec.reachability;
  if (!loaded || !spec) return null;
  const dataset = loaded.spec.datasets?.[spec.check];
  const startAction = loaded.spec.actions.find(a => a.id === spec.start);
  const stopAction = loaded.spec.actions.find(a => a.id === spec.stop);
  if (!dataset || !startAction || !stopAction) return null;
  const checkTarget = dataset.target;
  const checkParam = checkTarget && 'param' in checkTarget ? checkTarget.param : '';
  const controlParam = stopAction.target?.param ?? startAction.target?.param ?? '';
  const checkKind = checkTarget && fixedTargetKind(checkTarget);
  const startKind = startAction.target && fixedTargetKind(startAction.target);
  const stopKind = stopAction.target && fixedTargetKind(stopAction.target);
  if (!checkTarget || !checkParam || !controlParam || startAction.target?.param !== controlParam) return null;
  if (checkKind !== spec.target || startKind !== spec.target || stopKind !== spec.target) return null;
  return {
    loaded, spec, checkPermission: dataset.permission,
    startAction, stopAction, controlPermission: stopAction.permission, checkParam, controlParam, checkTarget,
  };
}

async function serverName(serverId: string): Promise<string> {
  const r = await rqlite.query('SELECT name FROM servers WHERE id = ?', [serverId]);
  return r.values?.[0]?.[0] ? String(r.values[0][0]) : 'a server';
}

async function pauseGate(
  row: GateRow,
  reason: string,
  opts: { userId?: string; ip?: string; settings?: ReachabilitySettings } = {},
): Promise<void> {
  const at = nowIso();
  const where = opts.settings
    ? `the ${opts.settings.tabLabel} tab of ${opts.settings.screenLabel}`
    : "this widget's gates page";
  try {
    await rqlite.execute(
      'UPDATE reachability_gates SET enabled = 0, paused_reason = ?, updated_at = ? WHERE id = ?',
      [reason.slice(0, 500), at, row.id],
    );
    await notify({
      kind: 'alert', severity: 'warning', audience: 'admin', link: await gateLink(row.server_id, row.widget_type, opts.settings),
      title: `Dependency check paused: ${row.resource_name}`.slice(0, 200),
      message: `${reason} Open ${where} and choose "Run as me" (or turn the gate on again) to resume it as you.`.slice(0, 2000),
      serverId: row.server_id,
      dedupeKey: `reachability-gate-paused:${row.id}:${at.slice(0, 10)}:${reason.slice(0, 60)}`,
      data: { gateId: row.id, kind: row.resource_kind, resource: row.resource_name },
    });
    await logAudit({
      userId: opts.userId, serverId: row.server_id, action: AuditActions.GATE_PAUSE, category: 'reachability',
      status: 'failure', ipAddress: opts.ip,
      details: JSON.stringify({ gate: row.id, kind: row.resource_kind, resource: row.resource_name, reason }).slice(0, 900),
    });
  } catch (err) {
    console.warn(`[reachability] could not pause ${row.id}: ${err instanceof Error ? err.message : err}`);
  }
}

async function persistState(row: GateRow, state: GateState, actionFailure?: ActionFailureState): Promise<void> {
  const failure = actionFailure ?? {
    action: row.action_fail_action ?? '', count: Number(row.action_fail_count) || 0, noticed_at: row.action_fail_notice_at ?? null,
  };
  await rqlite.execute(
    `UPDATE reachability_gates SET consecutive_fail = ?, consecutive_ok = ?, last_checked_at = ?, last_ok_at = ?, last_result = ?,
       held = ?, held_at = ?, action_fail_action = ?, action_fail_count = ?, action_fail_notice_at = ? WHERE id = ?`,
    [state.consecutive_fail, state.consecutive_ok, state.last_checked_at, state.last_ok_at,
      state.last_result ? JSON.stringify(state.last_result) : null, state.held ? 1 : 0, state.held_at,
      failure.action, failure.count, failure.noticed_at, row.id],
  );
}

/** Stop or start the gate's resource through the widget's action, as the gate's creator. */
async function act(viewer: TokenPayload, row: GateRow, use: ReachabilityUse, action: 'stop' | 'start', useAction: ActionSpec): Promise<{ ok: boolean; message: string }> {
  const res = await runWidgetAction(viewer, row.server_id, use.loaded, useAction, { params: { [use.controlParam]: row.resource_name }, confirm: true }, {});
  const json = await res.json().catch(() => null) as { data?: { success?: boolean; message?: string; jobId?: string }; error?: { message?: string } } | null;
  if (res.status >= 400 || json?.data?.success === false) {
    return { ok: false, message: json?.error?.message || json?.data?.message || `The action failed (HTTP ${res.status})` };
  }
  return { ok: true, message: json?.data?.message || `The ${action} action ran` };
}

/** Only the options the current widget declares reach the check; a stale key cannot break every run. */
function checkArgs(row: GateRow, use: ReachabilityUse, config: ReturnType<typeof gateConfigOf>, url: string): Record<string, unknown> {
  const options = Object.fromEntries(Object.entries(config.options).filter(([key]) => key in use.spec.options));
  return {
    ...options,
    [use.checkParam]: row.resource_name,
    url, timeout_s: config.timeout_s, accept: config.accept,
  };
}

/** Check one URL; a script or host error is an unknown answer for that URL, never a failure. */
async function checkOne(row: GateRow, use: ReachabilityUse, config: ReturnType<typeof gateConfigOf>, url: string): Promise<GateUrlCheck> {
  try {
    const answer = await loadDataset(row.server_id, use.loaded, use.spec.check, checkArgs(row, use, config, url));
    return checkResultOf(answer.data, use.spec.state, url) ?? unknownUrlCheck(url, 'The check did not return a state and an ok flag.');
  } catch (err) {
    return unknownUrlCheck(url, err instanceof Error ? err.message : String(err));
  }
}

/** One gate, one check, at most one action. */
export async function runGate(row: GateRow): Promise<void> {
  const state = gateStateOf(row);
  const config = gateConfigOf(row);
  if (!config.enabled || row.paused_reason) return;

  const loaded = await loadWidgetSpec(row.widget_type).catch(() => null);
  const use = reachabilityUse(loaded);
  if (!use) {
    await pauseGate(row, 'The widget no longer offers the reachability check and actions this gate uses.');
    return;
  }
  const requester = await requesterPayload(row.created_by_type, row.created_by_id);
  if (!requester) {
    await pauseGate(row, `The ${row.created_by_type === 'api_key' ? 'API key' : 'user'} that created this gate no longer exists or is disabled, so it cannot run as them.`, { settings: use.spec.settings });
    return;
  }
  const checkCtx = await resolveTarget(row.server_id, use.loaded, use.checkTarget, row.resource_name).catch(() => null);
  const controlCtx = use.stopAction.target
    ? await resolveTarget(row.server_id, use.loaded, use.stopAction.target, row.resource_name).catch(() => null)
    : null;
  if (!(await hasPermission(requester, use.checkPermission, row.server_id, checkCtx))
    || !(await hasPermission(requester, use.controlPermission, row.server_id, controlCtx))) {
    await pauseGate(row, `${requester.username} no longer holds the permission this gate needs (${use.checkPermission} and ${use.controlPermission}) on that server and resource, so it cannot run as them.`, { userId: requester.userId, settings: use.spec.settings });
    return;
  }

  const checks = await Promise.all(config.urls.map(url => checkOne(row, use, config, url)));
  const result = combineGateChecks(checks, config.mode, config.accept);

  const decision = decideGate(state, result, config);
  let nextState = decision.nextState;
  let actionFailure: ActionFailureState | undefined;
  if (decision.action !== 'none') {
    const action = decision.action === 'stop' ? use.stopAction : use.startAction;
    const outcome = await act(requester, row, use, decision.action, action).catch(err => ({ ok: false, message: err instanceof Error ? err.message : String(err) }));
    const at = nowIso();
    if (!outcome.ok) {
      // The transition did not happen: leave `held` as it was so the next tick tries again.
      nextState = { ...nextState, held: state.held, held_at: state.held_at };
      const failure = nextActionFailure({
        action: row.action_fail_action ?? '', count: Number(row.action_fail_count) || 0, noticed_at: row.action_fail_notice_at ?? null,
      }, decision.action, at);
      actionFailure = { action: failure.action, count: failure.count, noticed_at: failure.noticed_at };
      if (failure.notify) {
        await notify({
          kind: 'alert', severity: 'warning', audience: 'admin', link: await gateLink(row.server_id, row.widget_type, use.spec.settings),
          title: `${row.resource_name} on ${await serverName(row.server_id)}: could not ${decision.action}`,
          message: `The gate could not ${decision.action} ${row.resource_name} after ${failure.count} checks in a row: ${outcome.message}`,
          serverId: row.server_id,
          dedupeKey: `reachability-gate-action-failed:${row.id}:${at.slice(0, 10)}`,
          data: { gateId: row.id, kind: row.resource_kind, resource: row.resource_name, action: decision.action },
        });
      }
      await logAudit({
        userId: requester.userId, serverId: row.server_id, action: decision.action === 'stop' ? AuditActions.GATE_STOP : AuditActions.GATE_START,
        category: 'reachability', status: 'failure',
        details: JSON.stringify({ gate: row.id, kind: row.resource_kind, resource: row.resource_name, error: outcome.message, consecutive: failure.count }).slice(0, 900),
      });
    } else {
      actionFailure = { action: '', count: 0, noticed_at: null };
      const notice = actionNotice(row.resource_name, await serverName(row.server_id), decision.action, config, nextState);
      await notify({
        kind: 'alert', severity: decision.action === 'stop' ? 'warning' : 'success', audience: 'admin', link: await gateLink(row.server_id, row.widget_type, use.spec.settings),
        title: notice.title, message: notice.message, serverId: row.server_id,
        dedupeKey: `reachability-gate-${decision.action}:${row.id}:${at}`,
        data: { gateId: row.id, kind: row.resource_kind, resource: row.resource_name, action: decision.action },
      });
      await logAudit({
        userId: requester.userId, serverId: row.server_id, action: decision.action === 'stop' ? AuditActions.GATE_STOP : AuditActions.GATE_START,
        category: 'reachability', status: 'success',
        details: JSON.stringify({ gate: row.id, kind: row.resource_kind, resource: row.resource_name, urls: config.urls, mode: config.mode, reason: decision.reason, message: outcome.message }).slice(0, 900),
      });
    }
  }
  await persistState(row, nextState, actionFailure);
}

/** The interval a gate is due after, in milliseconds (a gate never checked is due now). */
function isDue(row: GateRow, now: number): boolean {
  if (!row.last_checked_at) return true;
  const last = Date.parse(row.last_checked_at);
  if (Number.isNaN(last)) return true;
  return now - last >= Math.max(10, Number(row.interval_s) || 30) * 1000;
}

const inFlight = new Set<string>();

/** Try to claim one due gate: only a caller that still sees the `last_checked_at` it read may check it. */
async function claim(row: GateRow, at: string): Promise<boolean> {
  const r = await rqlite.execute(
    'UPDATE reachability_gates SET last_checked_at = ? WHERE id = ? AND enabled = 1 AND paused_reason IS NULL AND last_checked_at IS ?',
    [at, row.id, row.last_checked_at],
  );
  return Number(r.rows_affected) === 1;
}

/** One engine tick: claim up to `MAX_PARALLEL` due gates and run them. */
export async function tickGates(now = new Date()): Promise<number> {
  const g = globalThis as unknown as { __bosunGateTick?: boolean };
  if (g.__bosunGateTick) return 0;
  if (!(await isLeader())) return 0;
  g.__bosunGateTick = true;
  try {
    const rows = rowsToObjects(await rqlite.query(
      'SELECT * FROM reachability_gates WHERE enabled = 1 AND paused_reason IS NULL ORDER BY last_checked_at LIMIT ?',
      [MAX_GATES_PER_TICK],
    )) as unknown as GateRow[];
    const due = rows.filter(r => !inFlight.has(r.id) && r.enabled === 1 && !r.paused_reason && isDue(r, now.getTime()));
    let started = 0;
    for (let i = 0; i < due.length; i += MAX_PARALLEL) {
      const batch = due.slice(i, i + MAX_PARALLEL);
      await Promise.all(batch.map(async row => {
        if (inFlight.has(row.id)) return;
        if (!(await claim(row, now.toISOString()))) return;
        inFlight.add(row.id);
        started++;
        try {
          await runGate({ ...row, last_checked_at: now.toISOString() });
        } catch (err) {
          console.warn(`[reachability] check of ${row.id} failed: ${err instanceof Error ? err.message : err}`);
        } finally {
          inFlight.delete(row.id);
        }
      }));
    }
    return started;
  } finally {
    g.__bosunGateTick = false;
  }
}

/** Start the 5 s loop (leader only), once per process. */
export function startReachabilityEngine(): void {
  const g = globalThis as unknown as { __bosunReachabilityTimer?: NodeJS.Timeout };
  if (g.__bosunReachabilityTimer) return;
  g.__bosunReachabilityTimer = setInterval(() => {
    void tickGates().catch(err => console.warn(`[reachability] tick failed: ${err instanceof Error ? err.message : err}`));
  }, TICK_MS);
  // Do not keep a one-shot script or a test process alive just for the loop.
  g.__bosunReachabilityTimer.unref?.();
}
