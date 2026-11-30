/**
 * Reachability gates: create, read, change, delete and check now, with the same rules the engine applies.
 *
 * A gate belongs to one resource on one server and to the installed widget whose spec declares `reachability`
 * (the check dataset and the start/stop actions). Its creator is stored like a schedule's requester. Creating or
 * changing a gate needs the permission of the stop action (so nobody can let a gate stop a resource they may not
 * control); viewing needs the check dataset's permission (the resource's view permission).
 */
import crypto from 'crypto';
import type { TokenPayload } from '@/lib/auth/jwt';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { hasPermission } from '@/lib/permissions/authorize';
import { serverVisible, visibleServerIds } from '@/lib/permissions/effective';
import { loadWidgetSpec, loadDataset, type LoadedSpec } from '@/lib/widgets/runtime/execute';
import { resolveTarget } from '@/lib/widgets/runtime/resource-check';
import { fixedTargetKind, type ResourceTarget } from '@/lib/widgets/runtime/resources';
import type { ActionSpec } from '@/lib/widgets/runtime/spec';
import type { ReachabilityOptionSpec, ReachabilitySpec } from '@/lib/widgets/runtime/spec-reachability';
import { requesterOf } from '@/lib/access/requests';
import { validateParamValues } from '@/lib/widgets/runtime/script-run';
import {
  acceptsStatus, checkResultOf, combineGateChecks, gateConfigOf, parseLastResult, parseOptions, parseUrls, unknownUrlCheck,
  type GateMode, type GateRow,
} from './model';
import type { ReachabilityGate } from './dto';

const RESOURCE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const RESOURCE_KIND_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export class GateError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'VALIDATION') { super(message); }
}

export type GateDto = ReachabilityGate;

interface ReachabilityUse {
  loaded: LoadedSpec;
  spec: ReachabilitySpec;
  checkPermission: string;
  controlAction: ActionSpec;
  controlPermission: string;
  checkParam: string;
  controlParam: string;
  checkTarget: ResourceTarget;
}

const nowIso = () => new Date().toISOString();

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new GateError(`${field} must be text of 1-${max} characters`);
  return v.trim();
}

function integer(v: unknown, field: string, low: number, high: number, fallback?: number): number {
  const n = v === undefined || v === null || v === '' ? fallback : Number(v);
  if (n === undefined || !Number.isInteger(n) || n < low || n > high) {
    throw new GateError(`${field} must be a whole number from ${low} to ${high}`);
  }
  return n;
}

/** `200-399`, `200,204,301-399`: every token is a status or a range, low to high, from 100 to 599. */
export function validateAccept(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 200) throw new GateError('accept must be status ranges such as "200-399"');
  const tokens = raw.trim().split(/[\s,]+/).filter(Boolean);
  if (!tokens.length || tokens.length > 20) throw new GateError('accept must hold from 1 to 20 status ranges');
  for (const token of tokens) {
    const m = /^(\d{3})(?:-(\d{3}))?$/.exec(token);
    if (!m) throw new GateError('accept must hold statuses or ranges of three digits, such as 200-399');
    const low = Number(m[1]);
    const high = m[2] ? Number(m[2]) : low;
    if (low < 100 || high > 599 || low > high) throw new GateError('accept ranges must go from 100 to 599, low to high');
    if (!acceptsStatus(token, low)) throw new GateError(`accept: "${token}" is not a status range`);
  }
  return tokens.join(',');
}

export function validateGateUrls(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 10) throw new GateError('urls must be a list of 1-10 URLs');
  const urls = raw.map((value, i) => {
    try { return validateGateUrl(value); } catch (err) {
      const message = err instanceof GateError ? err.message : String(err);
      throw new GateError(`urls[${i}]: ${message}`);
    }
  });
  if (new Set(urls).size !== urls.length) throw new GateError('urls must not contain duplicate URLs');
  return urls;
}

export function validateGateMode(raw: unknown): GateMode {
  if (raw === undefined || raw === null || raw === '') return 'all';
  if (raw === 'all' || raw === 'any') return raw;
  throw new GateError('mode must be "all" (every URL must answer) or "any" (one is enough)');
}

export function validateGateUrl(raw: unknown): string {
  const value = text(raw, 'url', 500);
  let url: URL;
  try { url = new URL(value); } catch { throw new GateError('url must be an absolute http or https URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new GateError('url must start with http:// or https://');
  if (url.username || url.password) throw new GateError('url must not carry a user name or password');
  return value;
}

/** The reachability declaration of one installed widget, and the permissions a gate needs. */
async function reachabilityUse(widgetType: string): Promise<ReachabilityUse> {
  const loaded = await loadWidgetSpec(widgetType);
  const spec = loaded?.spec.reachability;
  if (!loaded || !spec) throw new GateError('That widget does not offer dependency checks', 404, 'NOT_FOUND');
  const dataset = loaded.spec.datasets?.[spec.check];
  if (!dataset) throw new GateError('The widget no longer offers its dependency check', 409, 'STALE_WIDGET');
  const controlAction = loaded.spec.actions.find(a => a.id === spec.stop);
  if (!controlAction) throw new GateError('The widget no longer offers the stop action of its gate', 409, 'STALE_WIDGET');
  const startAction = loaded.spec.actions.find(a => a.id === spec.start);
  if (!startAction) throw new GateError('The widget no longer offers the start action of its gate', 409, 'STALE_WIDGET');
  const checkTarget = dataset.target;
  if (!checkTarget || !('kind' in checkTarget) || fixedTargetKind(checkTarget) !== spec.target) {
    throw new GateError('The widget gate does not name the parameter of its resource', 409, 'STALE_WIDGET');
  }
  const checkParam = checkTarget.param;
  const controlParam = controlAction.target?.param ?? startAction.target?.param ?? '';
  const startKind = startAction.target && fixedTargetKind(startAction.target);
  const stopKind = controlAction.target && fixedTargetKind(controlAction.target);
  if (!checkParam || !controlParam || startAction.target?.param !== controlParam || startKind !== spec.target || stopKind !== spec.target) {
    throw new GateError('The widget gate does not name the parameter of its resource', 409, 'STALE_WIDGET');
  }
  return {
    loaded, spec, checkPermission: dataset.permission,
    controlAction, controlPermission: controlAction.permission, checkParam, controlParam, checkTarget,
  };
}

function parseRow(raw: unknown): GateRow | null {
  if (!raw || typeof raw !== 'object') return null;
  return raw as GateRow;
}

function dto(row: GateRow, serverName: string | null, canManage: boolean): GateDto {
  return {
    id: row.id,
    server_id: row.server_id,
    server_name: serverName,
    widget_type: row.widget_type,
    resource: { kind: row.resource_kind, name: row.resource_name },
    url: row.url,
    urls: parseUrls(row.urls, row.url),
    mode: row.mode === 'any' ? 'any' : 'all',
    options: parseOptions(row.options),
    interval_s: Number(row.interval_s),
    timeout_s: Number(row.timeout_s),
    fail_after: Number(row.fail_after),
    recover_after: Number(row.recover_after),
    accept: row.accept,
    enabled: row.enabled === 1,
    consecutive_fail: Number(row.consecutive_fail),
    consecutive_ok: Number(row.consecutive_ok),
    last_checked_at: row.last_checked_at ?? null,
    last_ok_at: row.last_ok_at ?? null,
    last_result: parseLastResult(row.last_result),
    held: row.held === 1,
    held_at: row.held_at ?? null,
    paused_reason: row.paused_reason ?? null,
    created_by: { type: row.created_by_type, id: row.created_by_id, name: row.created_by_name },
    created_at: row.created_at,
    updated_at: row.updated_at,
    can_manage: canManage,
  };
}

async function serverNameMap(): Promise<Map<string, string>> {
  return new Map(rowsToObjects(await rqlite.query('SELECT id, name FROM servers')).map(r => [String(r.id), String(r.name)]));
}

async function loadRow(serverId: string, kind: string, name: string): Promise<GateRow | null> {
  return parseRow(rowsToObjects(await rqlite.query(
    'SELECT * FROM reachability_gates WHERE server_id = ? AND resource_kind = ? AND resource_name = ?', [serverId, kind, name],
  ))[0]);
}

async function serverExists(serverId: string): Promise<boolean> {
  const r = await rqlite.query('SELECT 1 FROM servers WHERE id = ?', [serverId]);
  return !!r.values?.length;
}

async function canManageGate(viewer: TokenPayload, row: GateRow, use: ReachabilityUse): Promise<boolean> {
  const ctx = await resolveTarget(row.server_id, use.loaded, use.controlAction.target!, row.resource_name).catch(() => null);
  return hasPermission(viewer, use.controlPermission, row.server_id, ctx);
}

async function canViewGate(viewer: TokenPayload, row: GateRow, use: ReachabilityUse): Promise<boolean> {
  const ctx = await resolveTarget(row.server_id, use.loaded, use.checkTarget, row.resource_name).catch(() => null);
  return hasPermission(viewer, use.checkPermission, row.server_id, ctx);
}

/** The gates on one server the caller may see (the resource's view permission). */
export async function listServerGates(viewer: TokenPayload, serverId: string): Promise<GateDto[]> {
  if (!(await serverExists(serverId)) || !(await serverVisible(viewer, serverId))) {
    throw new GateError('Server not found', 404, 'NOT_FOUND');
  }
  const names = await serverNameMap();
  const rows = rowsToObjects(await rqlite.query(
    'SELECT * FROM reachability_gates WHERE server_id = ? ORDER BY resource_kind, resource_name', [serverId],
  )).map(parseRow).filter((r): r is GateRow => !!r);
  const out: GateDto[] = [];
  for (const row of rows) {
    const use = await reachabilityUse(row.widget_type).catch(() => null);
    if (!use || !(await canViewGate(viewer, row, use))) continue;
    out.push(dto(row, names.get(row.server_id) ?? null, await canManageGate(viewer, row, use)));
  }
  return out;
}

/** Every gate on every server the caller may see. */
export async function listGates(viewer: TokenPayload): Promise<GateDto[]> {
  const visible = await visibleServerIds(viewer);
  const names = await serverNameMap();
  const rows = rowsToObjects(await rqlite.query('SELECT * FROM reachability_gates ORDER BY created_at DESC'))
    .map(parseRow).filter((r): r is GateRow => !!r)
    .filter(r => visible === '*' || visible.has(r.server_id));
  const out: GateDto[] = [];
  for (const row of rows) {
    const use = await reachabilityUse(row.widget_type).catch(() => null);
    if (!use || !(await canViewGate(viewer, row, use))) continue;
    out.push(dto(row, names.get(row.server_id) ?? null, await canManageGate(viewer, row, use)));
  }
  return out;
}

async function loadVisible(viewer: TokenPayload, serverId: string, kind: string, name: string): Promise<{ row: GateRow; use: ReachabilityUse }> {
  if (!kind || !RESOURCE_KIND_RE.test(kind)) throw new GateError('kind must be a resource kind', 404, 'NOT_FOUND');
  if (!name || !RESOURCE_NAME_RE.test(name)) throw new GateError('name must name a resource', 404, 'NOT_FOUND');
  if (!(await serverExists(serverId)) || !(await serverVisible(viewer, serverId))) throw new GateError('Gate not found', 404, 'NOT_FOUND');
  const row = await loadRow(serverId, kind, name);
  if (!row) throw new GateError('Gate not found', 404, 'NOT_FOUND');
  const use = await reachabilityUse(row.widget_type).catch(() => null);
  if (!use || !(await canViewGate(viewer, row, use))) throw new GateError('Gate not found', 404, 'NOT_FOUND');
  return { row, use };
}

export async function getGate(viewer: TokenPayload, serverId: string, kind: string, name: string): Promise<GateDto> {
  const { row, use } = await loadVisible(viewer, serverId, kind, name);
  const names = await serverNameMap();
  return dto(row, names.get(row.server_id) ?? null, await canManageGate(viewer, row, use));
}

export interface GateInput {
  widget_type?: unknown;
  /** The URL list (1-10). `url` is still accepted for older callers. */
  urls?: unknown;
  url?: unknown;
  mode?: unknown;
  options?: unknown;
  interval_s?: unknown;
  timeout_s?: unknown;
  fail_after?: unknown;
  recover_after?: unknown;
  accept?: unknown;
  enabled?: unknown;
}

function canonicalOptions(options: Record<string, string>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(options).sort(([a], [b]) => a.localeCompare(b))));
}

/**
 * Validate the widget-specific options against the widget's own parameter rules. Empty values are left out (so a
 * script default applies); a default the widget declares is stored when no value is given.
 */
export function validateGateOptions(
  specs: Record<string, ReachabilityOptionSpec>,
  raw: unknown,
  existing: Record<string, string> = {},
): Record<string, string> {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
    throw new GateError('options must be an object');
  }
  const given = (raw ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!(key in specs)) throw new GateError(`options.${key} is not one this widget declares`);
  }
  const out: Record<string, string> = Object.fromEntries(
    Object.entries(existing).filter(([key]) => key in specs),
  );
  for (const [key, spec] of Object.entries(specs)) {
    if (raw !== undefined && key in given) {
      const value = given[key];
      if (value === undefined || value === null || value === '') {
        delete out[key];
      } else {
        try {
          out[key] = validateParamValues({ [key]: spec }, { [key]: value })[key];
        } catch (err) {
          throw new GateError(`options.${key}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    if (!(key in out) && spec.default !== undefined) out[key] = String(spec.default);
  }
  return out;
}

/**
 * Create or replace a gate. The path names the server, resource kind and resource, so a second PUT changes the same
 * gate; changing the resource means creating another gate. Disabling or deleting a held gate never starts it.
 */
export async function upsertGate(viewer: TokenPayload, serverId: string, kind: string, name: string, raw: GateInput, ip?: string): Promise<GateDto> {
  if (!kind || !RESOURCE_KIND_RE.test(kind)) throw new GateError('kind must be a resource kind');
  if (!name || !RESOURCE_NAME_RE.test(name)) throw new GateError('name must name a resource');
  if (!(await serverExists(serverId)) || !(await serverVisible(viewer, serverId))) throw new GateError('Server not found', 404, 'NOT_FOUND');
  const existing = await loadRow(serverId, kind, name);
  const widgetType = text(raw.widget_type ?? existing?.widget_type, 'widget_type', 60);
  const use = await reachabilityUse(widgetType);
  if (use.spec.target !== kind) throw new GateError(`That widget's gates act on a "${use.spec.target}", not a "${kind}"`);
  const ctx = await resolveTarget(serverId, use.loaded, use.controlAction.target!, name).catch(() => null);
  if (!(await hasPermission(viewer, use.controlPermission, serverId, ctx))) {
    throw new GateError(`You do not hold the permission this gate needs to stop that resource (${use.controlPermission})`, 403, 'FORBIDDEN');
  }

  const existingConfig = existing ? gateConfigOf(existing) : null;
  const urls = raw.urls !== undefined
    ? validateGateUrls(raw.urls)
    : raw.url !== undefined
      ? validateGateUrls([raw.url])
      : existingConfig?.urls.length
        ? existingConfig.urls
        : validateGateUrls(raw.urls);
  const url = urls[0];
  const mode = raw.mode === undefined ? (existingConfig?.mode ?? 'all') : validateGateMode(raw.mode);
  const oldOptions = parseOptions(existing?.options);
  const options = validateGateOptions(use.spec.options, raw.options, oldOptions);
  const interval = integer(raw.interval_s === undefined ? existing?.interval_s : raw.interval_s, 'interval_s', 10, 3600, 30);
  const timeout = integer(raw.timeout_s === undefined ? existing?.timeout_s : raw.timeout_s, 'timeout_s', 1, 120, 5);
  const failAfter = integer(raw.fail_after === undefined ? existing?.fail_after : raw.fail_after, 'fail_after', 1, 20, 3);
  const recoverAfter = integer(raw.recover_after === undefined ? existing?.recover_after : raw.recover_after, 'recover_after', 1, 20, 2);
  const accept = validateAccept(raw.accept ?? existing?.accept ?? '200-399');
  // A paused gate resumes when it is saved again without an explicit flag (the UI's "Run as me" sends {}).
  // A gate someone disabled by hand stays disabled unless the save says otherwise.
  const enabled = raw.enabled === undefined
    ? (existing ? (existing.paused_reason ? true : existing.enabled === 1) : true)
    : raw.enabled;
  if (typeof enabled !== 'boolean') throw new GateError('enabled must be true or false');

  const at = nowIso();
  const who = requesterOf(viewer);
  const optionsJson = JSON.stringify(options);
  if (existing) {
    const checkChanged = JSON.stringify(urls) !== JSON.stringify(existingConfig?.urls ?? []) || mode !== existingConfig?.mode
      || canonicalOptions(options) !== canonicalOptions(oldOptions) || accept !== existing.accept;
    await rqlite.execute(
      `UPDATE reachability_gates SET widget_type = ?, url = ?, options = ?, interval_s = ?, timeout_s = ?, fail_after = ?, recover_after = ?,
         accept = ?, enabled = ?, consecutive_fail = ?, consecutive_ok = ?,
         created_by_type = ?, created_by_id = ?, created_by_name = ?,
         updated_at = ?, paused_reason = CASE WHEN ? = 1 THEN NULL ELSE paused_reason END,
         urls = ?, mode = ?
       WHERE id = ?`,
      [widgetType, url, optionsJson, interval, timeout, failAfter, recoverAfter, accept, enabled ? 1 : 0,
        checkChanged ? 0 : Number(existing.consecutive_fail) || 0,
        checkChanged ? 0 : Number(existing.consecutive_ok) || 0,
        who.type, who.id, who.name, at, enabled ? 1 : 0,
        JSON.stringify(urls), mode, existing.id],
    );
    await logAudit({
      userId: viewer.userId, serverId, action: AuditActions.GATE_UPDATE, category: 'reachability', status: 'success', ipAddress: ip,
      details: JSON.stringify({ gate: existing.id, widget: widgetType, kind, resource: name, urls, mode, options, enabled, accept }).slice(0, 900),
    });
  } else {
    const id = crypto.randomUUID();
    await rqlite.execute(
      `INSERT INTO reachability_gates (id, server_id, widget_type, resource_kind, resource_name, url, urls, mode, options, interval_s, timeout_s,
         fail_after, recover_after, accept, enabled, created_by_type, created_by_id, created_by_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, serverId, widgetType, kind, name, url, JSON.stringify(urls), mode, optionsJson, interval, timeout, failAfter, recoverAfter, accept, enabled ? 1 : 0,
        who.type, who.id, who.name, at, at],
    );
    await logAudit({
      userId: viewer.userId, serverId, action: AuditActions.GATE_CREATE, category: 'reachability', status: 'success', ipAddress: ip,
      details: JSON.stringify({ gate: id, widget: widgetType, kind, resource: name, urls, mode, options, interval, timeout, fail_after: failAfter, recover_after: recoverAfter, accept }).slice(0, 900),
    });
  }
  return getGate(viewer, serverId, kind, name);
}

/** Delete a gate. A resource it holds stays stopped (the dialog says so). */
export async function deleteGate(viewer: TokenPayload, serverId: string, kind: string, name: string, ip?: string): Promise<void> {
  const { row, use } = await loadVisible(viewer, serverId, kind, name);
  const ctx = await resolveTarget(serverId, use.loaded, use.controlAction.target!, name).catch(() => null);
  if (!(await hasPermission(viewer, use.controlPermission, serverId, ctx))) {
    throw new GateError(`You do not hold the permission this gate needs to stop that resource (${use.controlPermission})`, 403, 'FORBIDDEN');
  }
  await rqlite.execute('DELETE FROM reachability_gates WHERE id = ?', [row.id]);
  await logAudit({
    userId: viewer.userId, serverId, action: AuditActions.GATE_DELETE, category: 'reachability', status: 'success', ipAddress: ip,
    details: JSON.stringify({ gate: row.id, kind, resource: name, held: row.held === 1 }).slice(0, 900),
  });
}

/** Run the gate's check once and return its row; nothing is written and the state does not change. */
export async function checkGateNow(viewer: TokenPayload, serverId: string, kind: string, name: string): Promise<Record<string, unknown>> {
  const { row, use } = await loadVisible(viewer, serverId, kind, name);
  const config = gateConfigOf(row);
  const options = Object.fromEntries(Object.entries(config.options).filter(([key]) => key in use.spec.options));
  const checks = await Promise.all(config.urls.map(async url => {
    try {
      const args: Record<string, unknown> = {
        ...options,
        [use.checkParam]: row.resource_name,
        url, timeout_s: config.timeout_s, accept: config.accept,
      };
      const answer = await loadDataset(serverId, use.loaded, use.spec.check, args);
      return checkResultOf(answer.data, use.spec.state, url) ?? unknownUrlCheck(url, 'The check did not return a state and an ok flag.');
    } catch (err) {
      return unknownUrlCheck(url, err instanceof Error ? err.message : String(err));
    }
  }));
  const result = combineGateChecks(checks, config.mode, config.accept);
  return { ...result, mode: config.mode, [use.spec.state.field]: result.state };
}
