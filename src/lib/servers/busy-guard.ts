/**
 * The "busy guard": the one check that stops Bosun from destroying work in progress on a host.
 *
 * A widget package may offer a read-only guard script (`spec.guard`, level 35) that answers whether the host is busy
 * right now (a parity check, a long render, a backup). A guard is active on a server when an enabled widget instance of
 * that type is placed on a dashboard of that server and its `when` holds. Every disruptive action and every restart asks
 * all active guards, in parallel, immediately before the command or job starts; any `busy` or UNKNOWN answer blocks.
 * With no guard on a server nothing is asked and nothing extra is sent to the host.
 *
 * The answer is always live: it is never cached or read from a stored snapshot, because the host's state can change
 * between one click and the next. A guard is untrusted host output, so its text is stripped of control characters and
 * capped before it reaches an audit entry or a person.
 */
import { NextResponse } from 'next/server';
import type { TokenPayload } from '@/lib/auth/jwt';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { fail } from '@/lib/api/response';
import { logAudit } from '@/lib/audit/logger';
import { hasPermission } from '@/lib/permissions/authorize';
import { principalInfo } from '@/lib/auth/principal';
import { configValue } from '@/lib/collect/package-state';
import { evalCond, type Cond, type GuardSpec } from '@/lib/widgets/runtime/spec';
import { loadWidgetSpec, runScript, type LoadedSpec } from '@/lib/widgets/runtime/execute';
import { validateParamValue } from '@/lib/widgets/runtime/script-run';
import { findAdapter } from '@/lib/os/registry';
import { platformOrDefault } from '@/lib/os/platforms';
import type { ScriptSpec } from '@/lib/widgets/runtime/spec-v2';

/** The longest piece of host text Bosun keeps (a reason, a guard's own error line). */
export const MAX_GUARD_TEXT = 300;
const MAX_LABEL = 60;

/**
 * Host text as Bosun shows and records it: control characters (and line breaks) become spaces, runs of whitespace
 * collapse, and the result is capped. A guard's answer is untrusted, so nothing else of it is passed on.
 */
export function sanitizeHostText(raw: unknown, max = MAX_GUARD_TEXT): string {
  const text = typeof raw === 'string' ? raw : '';
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

/** One enabled widget instance of a server that offers a guard whose `when` holds for it. */
export interface ActiveGuard {
  widgetType: string;
  displayName: string;
  instanceId: string;
  config: Record<string, unknown>;
  guard: GuardSpec;
  loaded: LoadedSpec;
  /** The server's platform id, for validating the guard's parameters. */
  platform: string;
}

/** What one guard said. `free` is the only answer that lets the caller continue. */
export interface GuardAnswer {
  state: 'free' | 'busy' | 'unknown';
  widgetType: string;
  label: string;
  /** Why the host is busy, or why this guard could not tell (already sanitized). */
  reason: string | null;
}

/** The server fields a guard's `when` may read, in the same shape the collectors use. */
async function conditionServer(serverId: string): Promise<Record<string, unknown>> {
  const o = rowsToObjects(await rqlite.query(
    'SELECT id, name, hostname, platform, os_type, os_version FROM servers WHERE id = ?', [serverId], { level: 'none' }))[0] ?? {};
  const platform = platformOrDefault(o.platform);
  return { ...o, platform, family: findAdapter(platform)?.family ?? null };
}

/**
 * The guards that apply to this server right now: one per enabled widget instance of a type that declares a guard, on a
 * dashboard of this server, whose `when` holds. The order is the instance order, so the guard that blocks is the same
 * one on every call.
 */
export async function activeGuards(serverId: string): Promise<ActiveGuard[]> {
  const rows = rowsToObjects(await rqlite.query(
    `SELECT w.id, w.widget_type, w.config, c.display_name
       FROM widgets w JOIN custom_widgets c ON c.type = w.widget_type
      WHERE w.server_id = ? ORDER BY w.created_at, w.id`, [serverId], { level: 'none' }));
  if (!rows.length) return [];
  const server = await conditionServer(serverId);
  const platform = String(server.platform ?? 'linux');
  const specs = new Map<string, LoadedSpec | null>();
  const out: ActiveGuard[] = [];
  for (const row of rows) {
    const widgetType = String(row.widget_type ?? '');
    if (!widgetType) continue;
    if (!specs.has(widgetType)) specs.set(widgetType, await loadWidgetSpec(widgetType));
    const loaded = specs.get(widgetType);
    const guard = loaded?.spec.guard;
    // A disabled widget type has no spec, so its guard is gone too: nothing is asked for it.
    if (!loaded || !guard) continue;
    let config: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(row.config ?? '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
    } catch { /* an unreadable setting is no setting */ }
    if (guard.when && !evalCond(guard.when as Cond, { config, server })) continue;
    out.push({
      widgetType, displayName: String(row.display_name ?? widgetType), instanceId: String(row.id ?? ''), config, guard, loaded, platform,
    });
  }
  return out;
}

/** The parameters the guard script runs with: the instance's settings, then the script's own defaults. */
function guardArgs(instance: ActiveGuard, script: ScriptSpec, platform: string): Record<string, unknown> {
  const given: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(instance.guard.args ?? {})) {
    const value = configValue(instance.config, path);
    // Only a scalar setting can fill a parameter; anything else falls back to the script's own default.
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
    const text = String(value);
    if (!text) continue;
    try { given[name] = validateParamValue(script.params, name, text, platform); } catch { /* an invalid setting falls back to the default */ }
  }
  return given;
}

/** The JSON object a guard printed, or null when it printed nothing Bosun can read. */
function parseGuardAnswer(stdout: string): Record<string, unknown> | null {
  const out = stdout.trim();
  if (!out) return null;
  const line = out.split(/\r?\n/).reverse().find(l => /^[[{]/.test(l.trim()))?.trim();
  try {
    const body = JSON.parse(line ?? out) as unknown;
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch { return null; }
}

/** Ask one guard. Anything but a clear `busy: true` / `busy: false` is UNKNOWN, which also blocks. */
export async function askGuard(serverId: string, instance: ActiveGuard): Promise<GuardAnswer> {
  const widgetType = instance.widgetType;
  const label = instance.displayName;
  const unknown = (why: string): GuardAnswer => ({ state: 'unknown', widgetType, label, reason: sanitizeHostText(why) });
  const script = instance.loaded.spec.scripts?.[instance.guard.script];
  if (!script) return unknown(`the widget no longer has the check "${instance.guard.script}"`);
  const timeoutSec = instance.guard.timeoutSec ?? script.timeoutSec;
  try {
    const r = await runScript(serverId, instance.loaded, instance.guard.script, guardArgs(instance, script, instance.platform), { timeoutSec });
    if (r.timedOut) return unknown(`the check did not answer within ${timeoutSec} s`);
    if (r.exitCode !== 0) {
      const detail = sanitizeHostText((r.stderr || r.stdout).trim().split(/\r?\n/).pop() ?? '', 200);
      return unknown(`the check failed (exit ${r.exitCode})${detail ? `: ${detail}` : ''}`);
    }
    const body = parseGuardAnswer(r.stdout);
    if (!body) return unknown('the check printed no answer Bosun could read');
    const own = sanitizeHostText(body.label, MAX_LABEL);
    const who = own || label;
    if (body.busy === false) return { state: 'free', widgetType, label: who, reason: null };
    if (body.busy === true) {
      const reason = sanitizeHostText(body.reason);
      return { state: 'busy', widgetType, label: who, reason: reason || `${who} says the host is busy` };
    }
    const answer = body.busy === null ? 'null' : body.busy === undefined ? 'nothing' : JSON.stringify(body.busy);
    return unknown(`${who} answered busy: ${sanitizeHostText(answer, 60)} instead of true or false`);
  } catch (error) {
    // A lost connection, a platform without the script, a missing package file: the guard could not be asked.
    return unknown(`${label} could not be asked: ${sanitizeHostText(error instanceof Error ? error.message : String(error))}`);
  }
}

async function serverName(serverId: string): Promise<string> {
  const r = await rqlite.query('SELECT name FROM servers WHERE id = ?', [serverId], { level: 'none' });
  return r.values?.[0]?.[0] ? String(r.values[0][0]) : '';
}

export interface BusyGuardOptions {
  /** What the caller is about to run, for the audit entry ("restart", "install updates"). */
  action: string;
  /** The audit action the caller's own entry uses (`server.power` or `widget.action`). */
  auditAction: string;
  /** The widget type, when a widget action asked. */
  widgetType?: string;
  /** The permission the caller already had to hold; an override is only honoured with it. */
  permission?: string;
  ip?: string;
  /**
   * Set by the two REST routes a signed-in person uses, and nowhere else. Schedules, access requests, MCP, reachability,
   * Portainer import and Bosun's own deploys leave it unset, so none of them can skip the guard.
   */
  allowOverride?: boolean;
  overrideBusy?: unknown;
  overrideText?: unknown;
}

/**
 * Ask every active guard of the server. Returns null when the caller may go ahead, or the error response to send back
 * (409 HOST_BUSY, 409 HOST_BUSY_UNKNOWN, or a refusal of the override itself). Every refusal and every override is
 * audited with the caller, the action, the guard and its reason.
 */
export async function guardHostBusy(
  auth: TokenPayload, serverId: string, opts: BusyGuardOptions,
): Promise<NextResponse | null> {
  const audit = (status: 'success' | 'failure', details: Record<string, unknown>) => logAudit({
    userId: auth.userId, serverId, action: opts.auditAction, status, ipAddress: opts.ip,
    details: JSON.stringify({ action: opts.action, ...(opts.widgetType ? { widget: opts.widgetType } : {}), ...details }).slice(0, 900),
  });

  const overrideRequested = opts.overrideBusy !== undefined || opts.overrideText !== undefined;
  const caller = principalInfo(auth);
  const person = caller.type === 'user';
  let mayOverride = false;
  if (overrideRequested) {
    // An override is a person's decision, never an unattended caller's: no API key, no MCP call, no schedule, no
    // approved access request. It also needs Full access and the permission the action itself needs.
    const allowed = opts.allowOverride === true && person && auth.role === 'admin'
      && (!opts.permission || await hasPermission(auth, opts.permission, serverId));
    if (!allowed) {
      await audit('failure', { busy_override: false, refused: 'override not permitted', caller: caller.type });
      return fail('Only a signed-in person with Full access may override a busy host', 403, 'OVERRIDE_NOT_ALLOWED');
    }
    mayOverride = true;
  }

  const guards = await activeGuards(serverId);
  // No guard on this server: nothing is asked, nothing is sent to the host, and the answer is exactly as before.
  if (!guards.length) return null;
  const answers = await Promise.all(guards.map(g => askGuard(serverId, g)));
  const blocker = answers.find(a => a.state !== 'free');
  if (!blocker) return null;

  if (mayOverride) {
    const name = await serverName(serverId);
    if (typeof opts.overrideText === 'string' && name && opts.overrideText.trim() === name) {
      await audit('success', { guard: blocker.widgetType, busy: blocker.state, reason: blocker.reason, busy_override: true });
      return null;
    }
    await audit('failure', { guard: blocker.widgetType, busy: blocker.state, reason: blocker.reason, busy_override: false, refused: 'server name mismatch' });
    return fail(
      `The server name you typed does not match "${name}", so the host was not overridden.`,
      400, 'OVERRIDE_TEXT_MISMATCH',
    );
  }

  const busy = blocker.state === 'busy';
  await audit('failure', { guard: blocker.widgetType, busy, reason: blocker.reason, busy_override: false });
  return busy
    ? fail(`${blocker.label} is busy: ${blocker.reason}`, 409, 'HOST_BUSY')
    : fail(`${blocker.label} could not tell whether the host is busy: ${blocker.reason}`, 409, 'HOST_BUSY_UNKNOWN');
}
