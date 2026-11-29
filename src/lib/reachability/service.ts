/**
 * Container gates: create, read, change, delete and check now, with the same rules the engine applies.
 *
 * A gate belongs to one container on one server and to the installed widget whose spec declares `reachability`
 * (the check dataset and the start/stop actions). Its creator is stored like a schedule's requester. Creating or
 * changing a gate needs the permission of the stop action (so nobody can let a gate stop a container they may not
 * control); viewing needs the check dataset's permission (the container's view permission).
 */
import crypto from 'crypto';
import type { TokenPayload } from '@/lib/auth/jwt';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { hasPermission } from '@/lib/permissions/authorize';
import { serverVisible, visibleServerIds } from '@/lib/permissions/effective';
import { loadWidgetSpec, loadDataset, type LoadedSpec } from '@/lib/widgets/runtime/execute';
import { resolveTarget } from '@/lib/widgets/runtime/resource-check';
import type { ActionSpec } from '@/lib/widgets/runtime/spec';
import type { ResourceTarget } from '@/lib/widgets/runtime/resources';
import type { ReachabilitySpec } from '@/lib/widgets/runtime/spec-reachability';
import { requesterOf } from '@/lib/access/requests';
import {
  acceptsStatus, parseLastResult, type GateLastResult, type GateRow,
} from './model';

const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const NETWORK_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export class ContainerGateError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'VALIDATION') { super(message); }
}

export interface ContainerGateDto {
  id: string;
  server_id: string;
  server_name: string | null;
  widget_type: string;
  resource: { kind: 'container'; name: string };
  url: string;
  network: string;
  interval_s: number;
  timeout_s: number;
  fail_after: number;
  recover_after: number;
  accept: string;
  enabled: boolean;
  consecutive_fail: number;
  consecutive_ok: number;
  last_checked_at: string | null;
  last_ok_at: string | null;
  last_result: GateLastResult | null;
  held: boolean;
  held_at: string | null;
  paused_reason: string | null;
  created_by: { type: 'user' | 'api_key'; id: string; name: string };
  created_at: string;
  updated_at: string;
  /** The caller holds the stop action's permission for this container. */
  can_manage: boolean;
}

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
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new ContainerGateError(`${field} must be text of 1-${max} characters`);
  return v.trim();
}

function integer(v: unknown, field: string, low: number, high: number, fallback?: number): number {
  const n = v === undefined || v === null || v === '' ? fallback : Number(v);
  if (n === undefined || !Number.isInteger(n) || n < low || n > high) {
    throw new ContainerGateError(`${field} must be a whole number from ${low} to ${high}`);
  }
  return n;
}

/** `200-399`, `200,204,301-399`: every token is a status or a range, low to high, from 100 to 599. */
export function validateAccept(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 200) throw new ContainerGateError('accept must be status ranges such as "200-399"');
  const tokens = raw.trim().split(/[\s,]+/).filter(Boolean);
  if (!tokens.length || tokens.length > 20) throw new ContainerGateError('accept must hold from 1 to 20 status ranges');
  for (const token of tokens) {
    const m = /^(\d{3})(?:-(\d{3}))?$/.exec(token);
    if (!m) throw new ContainerGateError('accept must hold statuses or ranges of three digits, such as 200-399');
    const low = Number(m[1]);
    const high = m[2] ? Number(m[2]) : low;
    if (low < 100 || high > 599 || low > high) throw new ContainerGateError('accept ranges must go from 100 to 599, low to high');
    if (!acceptsStatus(token, low)) throw new ContainerGateError(`accept: "${token}" is not a status range`);
  }
  return tokens.join(',');
}

export function validateGateUrl(raw: unknown): string {
  const value = text(raw, 'url', 500);
  let url: URL;
  try { url = new URL(value); } catch { throw new ContainerGateError('url must be an absolute http or https URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ContainerGateError('url must start with http:// or https://');
  if (url.username || url.password) throw new ContainerGateError('url must not carry a user name or password');
  return value;
}

function validateNetwork(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string' || !NETWORK_RE.test(raw.trim())) throw new ContainerGateError('network must be a Docker network name');
  return raw.trim();
}

/** The reachability declaration of one installed widget, and the permissions a gate needs. */
async function reachabilityUse(widgetType: string): Promise<ReachabilityUse> {
  const loaded = await loadWidgetSpec(widgetType);
  const spec = loaded?.spec.reachability;
  if (!loaded || !spec) throw new ContainerGateError('That widget does not offer reachability gates', 404, 'NOT_FOUND');
  const dataset = loaded.spec.datasets?.[spec.check];
  if (!dataset) throw new ContainerGateError('The widget no longer offers its reachability check', 409, 'STALE_WIDGET');
  const controlAction = loaded.spec.actions.find(a => a.id === spec.stop);
  if (!controlAction) throw new ContainerGateError('The widget no longer offers the stop action of its gate', 409, 'STALE_WIDGET');
  const startAction = loaded.spec.actions.find(a => a.id === spec.start);
  if (!startAction) throw new ContainerGateError('The widget no longer offers the start action of its gate', 409, 'STALE_WIDGET');
  const checkTarget = dataset.target;
  if (!checkTarget || !('kind' in checkTarget) || checkTarget.kind !== 'container') {
    throw new ContainerGateError('The widget gate does not name the parameter of its container', 409, 'STALE_WIDGET');
  }
  const checkParam = checkTarget.param;
  const controlParam = controlAction.target?.param ?? startAction.target?.param ?? '';
  if (!checkParam || !controlParam || startAction.target?.param !== controlParam) {
    throw new ContainerGateError('The widget gate does not name the parameter of its container', 409, 'STALE_WIDGET');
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

function dto(row: GateRow, serverName: string | null, canManage: boolean): ContainerGateDto {
  return {
    id: row.id,
    server_id: row.server_id,
    server_name: serverName,
    widget_type: row.widget_type,
    resource: { kind: 'container', name: row.resource_name },
    url: row.url,
    network: row.network ?? '',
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

async function loadRow(serverId: string, container: string): Promise<GateRow | null> {
  return parseRow(rowsToObjects(await rqlite.query(
    'SELECT * FROM container_gates WHERE server_id = ? AND resource_name = ?', [serverId, container],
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

/** The gates on one server the caller may see (the container's view permission). */
export async function listServerGates(viewer: TokenPayload, serverId: string): Promise<ContainerGateDto[]> {
  if (!(await serverExists(serverId)) || !(await serverVisible(viewer, serverId))) {
    throw new ContainerGateError('Server not found', 404, 'NOT_FOUND');
  }
  const names = await serverNameMap();
  const rows = rowsToObjects(await rqlite.query(
    'SELECT * FROM container_gates WHERE server_id = ? ORDER BY resource_name', [serverId],
  )).map(parseRow).filter((r): r is GateRow => !!r);
  const out: ContainerGateDto[] = [];
  for (const row of rows) {
    const use = await reachabilityUse(row.widget_type).catch(() => null);
    if (!use || !(await canViewGate(viewer, row, use))) continue;
    out.push(dto(row, names.get(row.server_id) ?? null, await canManageGate(viewer, row, use)));
  }
  return out;
}

/** Every gate on every server the caller may see. */
export async function listGates(viewer: TokenPayload): Promise<ContainerGateDto[]> {
  const visible = await visibleServerIds(viewer);
  const names = await serverNameMap();
  const rows = rowsToObjects(await rqlite.query('SELECT * FROM container_gates ORDER BY created_at DESC'))
    .map(parseRow).filter((r): r is GateRow => !!r)
    .filter(r => visible === '*' || visible.has(r.server_id));
  const out: ContainerGateDto[] = [];
  for (const row of rows) {
    const use = await reachabilityUse(row.widget_type).catch(() => null);
    if (!use || !(await canViewGate(viewer, row, use))) continue;
    out.push(dto(row, names.get(row.server_id) ?? null, await canManageGate(viewer, row, use)));
  }
  return out;
}

async function loadVisible(viewer: TokenPayload, serverId: string, container: string): Promise<{ row: GateRow; use: ReachabilityUse }> {
  if (!container || !CONTAINER_RE.test(container)) throw new ContainerGateError('container must name a container', 404, 'NOT_FOUND');
  if (!(await serverExists(serverId)) || !(await serverVisible(viewer, serverId))) throw new ContainerGateError('Gate not found', 404, 'NOT_FOUND');
  const row = await loadRow(serverId, container);
  if (!row) throw new ContainerGateError('Gate not found', 404, 'NOT_FOUND');
  const use = await reachabilityUse(row.widget_type).catch(() => null);
  if (!use || !(await canViewGate(viewer, row, use))) throw new ContainerGateError('Gate not found', 404, 'NOT_FOUND');
  return { row, use };
}

export async function getGate(viewer: TokenPayload, serverId: string, container: string): Promise<ContainerGateDto> {
  const { row, use } = await loadVisible(viewer, serverId, container);
  const names = await serverNameMap();
  return dto(row, names.get(row.server_id) ?? null, await canManageGate(viewer, row, use));
}

export interface GateInput {
  widget_type?: unknown;
  url?: unknown;
  network?: unknown;
  interval_s?: unknown;
  timeout_s?: unknown;
  fail_after?: unknown;
  recover_after?: unknown;
  accept?: unknown;
  enabled?: unknown;
}

/**
 * Create or replace a gate. The path names the server and container, so a second PUT changes the same gate; changing
 * the container means creating another gate. Disabling or deleting a held gate never starts the container.
 */
export async function upsertGate(viewer: TokenPayload, serverId: string, container: string, raw: GateInput, ip?: string): Promise<ContainerGateDto> {
  if (!container || !CONTAINER_RE.test(container)) throw new ContainerGateError('container must name a container');
  if (!(await serverExists(serverId)) || !(await serverVisible(viewer, serverId))) throw new ContainerGateError('Server not found', 404, 'NOT_FOUND');
  const existing = await loadRow(serverId, container);
  const widgetType = text(raw.widget_type ?? existing?.widget_type, 'widget_type', 60);
  const use = await reachabilityUse(widgetType);
  const ctx = await resolveTarget(serverId, use.loaded, use.controlAction.target!, container).catch(() => null);
  if (!(await hasPermission(viewer, use.controlPermission, serverId, ctx))) {
    throw new ContainerGateError(`You do not hold the permission this gate needs to stop that container (${use.controlPermission})`, 403, 'FORBIDDEN');
  }

  const url = validateGateUrl(raw.url ?? existing?.url);
  const network = raw.network === undefined && existing ? (existing.network ?? '') : validateNetwork(raw.network);
  const interval = integer(raw.interval_s === undefined ? existing?.interval_s : raw.interval_s, 'interval_s', 10, 3600, 30);
  const timeout = integer(raw.timeout_s === undefined ? existing?.timeout_s : raw.timeout_s, 'timeout_s', 1, 120, 5);
  const failAfter = integer(raw.fail_after === undefined ? existing?.fail_after : raw.fail_after, 'fail_after', 1, 20, 3);
  const recoverAfter = integer(raw.recover_after === undefined ? existing?.recover_after : raw.recover_after, 'recover_after', 1, 20, 2);
  const accept = validateAccept(raw.accept ?? existing?.accept ?? '200-399');
  const enabled = raw.enabled === undefined ? (existing ? existing.enabled === 1 : true) : raw.enabled;
  if (typeof enabled !== 'boolean') throw new ContainerGateError('enabled must be true or false');

  const at = nowIso();
  const who = requesterOf(viewer);
  if (existing) {
    const checkChanged = url !== existing.url || network !== (existing.network ?? '') || accept !== existing.accept;
    await rqlite.execute(
      `UPDATE container_gates SET widget_type = ?, url = ?, network = ?, interval_s = ?, timeout_s = ?, fail_after = ?, recover_after = ?,
         accept = ?, enabled = ?, consecutive_fail = ?, consecutive_ok = ?,
         created_by_type = ?, created_by_id = ?, created_by_name = ?,
         updated_at = ?, paused_reason = CASE WHEN ? = 1 THEN NULL ELSE paused_reason END
       WHERE id = ?`,
      [widgetType, url, network, interval, timeout, failAfter, recoverAfter, accept, enabled ? 1 : 0,
        checkChanged ? 0 : Number(existing.consecutive_fail) || 0,
        checkChanged ? 0 : Number(existing.consecutive_ok) || 0,
        who.type, who.id, who.name, at, enabled ? 1 : 0, existing.id],
    );
    await logAudit({
      userId: viewer.userId, serverId, action: AuditActions.CONTAINER_GATE_UPDATE, category: 'reachability', status: 'success', ipAddress: ip,
      details: JSON.stringify({ gate: existing.id, widget: widgetType, container, url, network, enabled, accept }).slice(0, 900),
    });
  } else {
    const id = crypto.randomUUID();
    await rqlite.execute(
      `INSERT INTO container_gates (id, server_id, widget_type, resource_kind, resource_name, url, network, interval_s, timeout_s,
         fail_after, recover_after, accept, enabled, created_by_type, created_by_id, created_by_name, created_at, updated_at)
       VALUES (?, ?, ?, 'container', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, serverId, widgetType, container, url, network, interval, timeout, failAfter, recoverAfter, accept, enabled ? 1 : 0,
        who.type, who.id, who.name, at, at],
    );
    await logAudit({
      userId: viewer.userId, serverId, action: AuditActions.CONTAINER_GATE_CREATE, category: 'reachability', status: 'success', ipAddress: ip,
      details: JSON.stringify({ gate: id, widget: widgetType, container, url, network, interval, timeout, fail_after: failAfter, recover_after: recoverAfter, accept }).slice(0, 900),
    });
  }
  return getGate(viewer, serverId, container);
}

/** Delete a gate. A container it holds stays stopped (the dialog says so). */
export async function deleteGate(viewer: TokenPayload, serverId: string, container: string, ip?: string): Promise<void> {
  const { row, use } = await loadVisible(viewer, serverId, container);
  const ctx = await resolveTarget(serverId, use.loaded, use.controlAction.target!, container).catch(() => null);
  if (!(await hasPermission(viewer, use.controlPermission, serverId, ctx))) {
    throw new ContainerGateError(`You do not hold the permission this gate needs to stop that container (${use.controlPermission})`, 403, 'FORBIDDEN');
  }
  await rqlite.execute('DELETE FROM container_gates WHERE id = ?', [row.id]);
  await logAudit({
    userId: viewer.userId, serverId, action: AuditActions.CONTAINER_GATE_DELETE, category: 'reachability', status: 'success', ipAddress: ip,
    details: JSON.stringify({ gate: row.id, container, held: row.held === 1 }).slice(0, 900),
  });
}

/** Run the gate's check once and return its row; nothing is written and the state does not change. */
export async function checkGateNow(viewer: TokenPayload, serverId: string, container: string): Promise<Record<string, unknown>> {
  const { row, use } = await loadVisible(viewer, serverId, container);
  const args: Record<string, unknown> = {
    [use.checkParam]: row.resource_name,
    url: row.url, network: row.network || '*', timeout_s: Number(row.timeout_s), accept: row.accept,
  };
  const answer = await loadDataset(serverId, use.loaded, use.spec.check, args).catch(err => {
    throw new ContainerGateError(err instanceof Error ? err.message : String(err), 502, 'CHECK_FAILED');
  });
  return (answer.data && typeof answer.data === 'object' && !Array.isArray(answer.data) ? answer.data : {}) as Record<string, unknown>;
}
