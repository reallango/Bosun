/**
 * Display sessions: the short-lived permission to connect a browser (or an MCP tool) to one remote display.
 *
 * A session is created by an authenticated request that already held the package action's permission. It is bound to
 * that principal, has a random unguessable id, may only be used for a short time to connect, and is closed when the
 * WebSocket goes away. The VNC password is stored encrypted with MASTER_KEY (the same scheme as SSH keys) and is only
 * returned to the principal that owns the session.
 */
import crypto from 'crypto';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { getMasterKey } from '@/lib/secrets';
import { encrypt, decrypt } from '@/lib/crypto/keys';
import type { DisplayEndpoint, DisplaySessionConfig } from './endpoint';

export const DEFAULT_CONNECT_TTL_SEC = 120;
export const MIN_CONNECT_TTL_SEC = 15;
export const MAX_CONNECT_TTL_SEC = 15 * 60;

export interface DisplaySession {
  id: string;
  /** A user id, or `apikey:<id>` for an API key. */
  userId: string;
  serverId: string;
  vmId: string;
  vmName: string | null;
  protocol: string;
  host: string;
  port: number;
  password?: string;
  warning: string | null;
  /** The package permission that was checked when the session was created. */
  permission: string;
  createdAt: number;
  expiresAt: number;
  closedAt: number | null;
  /** Set when the browser bridge claims the session; a second WebSocket for it is refused. */
  usedAt: number | null;
  /** Snapshot provider details (screenshot/input scripts); null for a VNC session. */
  config: DisplaySessionConfig | null;
}

export interface CreateDisplaySessionInput {
  userId: string;
  serverId: string;
  vmId: string;
  vmName?: string | null;
  protocol: string;
  host: string;
  port: number;
  password?: string;
  warning?: string | null;
  permission: string;
  config?: DisplaySessionConfig | null;
  now?: number;
}

/** The connect window from the environment, clamped to a sane range. */
export function connectTtlSec(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.DISPLAY_CONNECT_TTL_SEC);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_CONNECT_TTL_SEC;
  return Math.min(MAX_CONNECT_TTL_SEC, Math.max(MIN_CONNECT_TTL_SEC, Math.round(raw)));
}

/** The idle timeout of a connected display, clamped to a sane range. */
export function idleTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.DISPLAY_IDLE_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 10 * 60 * 1000;
  return Math.min(60 * 60 * 1000, Math.max(30 * 1000, Math.round(raw)));
}

/** A session may only be used by the principal that created it, and only within its connect window. */
export function sessionUsable(session: Pick<DisplaySession, 'userId' | 'expiresAt' | 'closedAt'>, principal: string, now = Date.now()): boolean {
  return !!principal && session.userId === principal && session.closedAt === null && session.expiresAt > now;
}

/** Like sessionUsable, but a single-use session may only be connected once. */
export function sessionConnectable(session: Pick<DisplaySession, 'userId' | 'expiresAt' | 'closedAt' | 'usedAt'>, principal: string, now = Date.now()): boolean {
  return sessionUsable(session, principal, now) && session.usedAt === null;
}

/** The owner-facing shape of a session (the console page's GET and the reconnect route). */
export function displaySessionInfo(session: DisplaySession) {
  return {
    id: session.id,
    server_id: session.serverId,
    vm_id: session.vmId,
    vm_name: session.vmName,
    protocol: session.protocol,
    provider: session.config?.provider ?? null,
    warning: session.warning,
    ...(session.password ? { password: session.password } : {}),
    idle_timeout_sec: Math.round(idleTimeoutMs() / 1000),
    expires_at: new Date(session.expiresAt).toISOString(),
  };
}

function masterKey(): string | null {
  const key = getMasterKey();
  return key || null;
}

function sealPassword(password?: string): string | null {
  if (!password) return null;
  const key = masterKey();
  if (!key) throw new Error('The display password cannot be encrypted because MASTER_KEY is not set on this Bosun.');
  return encrypt(password, key);
}

function openPassword(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const key = masterKey();
  if (!key) return undefined;
  try { return decrypt(value, key); } catch { return undefined; }
}

function toMillis(value: unknown): number {
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value ?? '').replace(' ', 'T') + (String(value ?? '').endsWith('Z') ? '' : 'Z'));
  return Number.isFinite(parsed) ? parsed : 0;
}

function rowToSession(row: Record<string, unknown>): DisplaySession {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    serverId: String(row.server_id),
    vmId: String(row.vm_id),
    vmName: row.vm_name == null ? null : String(row.vm_name),
    protocol: String(row.protocol || 'vnc'),
    host: String(row.host),
    port: Number(row.port),
    ...(row.password_enc ? { password: openPassword(row.password_enc) } : {}),
    warning: row.warning == null ? null : String(row.warning),
    permission: String(row.permission),
    createdAt: toMillis(row.created_at),
    expiresAt: toMillis(row.expires_at),
    closedAt: row.closed_at == null ? null : toMillis(row.closed_at),
    usedAt: row.used_at == null ? null : toMillis(row.used_at),
    config: parseSessionConfig(row.config),
  };
}

function parseSessionConfig(value: unknown): DisplaySessionConfig | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const v = JSON.parse(value) as Partial<DisplaySessionConfig>;
    if (!v || (v.type !== 'vnc' && v.type !== 'snapshot')) return null;
    return {
      type: v.type,
      ...(typeof v.provider === 'string' ? { provider: v.provider } : {}),
      ...(typeof v.screenshot === 'string' ? { screenshot: v.screenshot } : {}),
      ...(typeof v.input === 'string' ? { input: v.input } : {}),
      ...(typeof v.widgetType === 'string' ? { widgetType: v.widgetType } : {}),
      ...(typeof v.actionId === 'string' ? { actionId: v.actionId } : {}),
      ...(typeof v.targetParam === 'string' ? { targetParam: v.targetParam } : {}),
    };
  } catch { return null; }
}

/** The endpoint a session addresses; VNC keeps its host/port, snapshot keeps its provider scripts. */
export function sessionEndpoint(session: DisplaySession): DisplayEndpoint {
  if (session.config?.type === 'snapshot' || session.protocol === 'snapshot') {
    const c = session.config;
    return {
      protocol: 'snapshot',
      ...(c?.provider ? { provider: c.provider } : {}),
      ...(c?.screenshot ? { screenshot: c.screenshot } : {}),
      ...(c?.input ? { input: c.input } : {}),
      ...(c?.widgetType ? { widgetType: c.widgetType } : {}),
      ...(c?.actionId ? { actionId: c.actionId } : {}),
      ...(c?.targetParam ? { targetParam: c.targetParam } : {}),
      ...(session.vmName ? { name: session.vmName } : {}),
      ...(session.warning ? { warning: session.warning } : {}),
    };
  }
  return {
    protocol: session.protocol,
    host: session.host,
    port: session.port,
    ...(session.password ? { password: session.password } : {}),
    ...(session.vmName ? { name: session.vmName } : {}),
    ...(session.warning ? { warning: session.warning } : {}),
  };
}

export async function createDisplaySession(input: CreateDisplaySessionInput): Promise<DisplaySession> {
  const now = input.now ?? Date.now();
  const id = crypto.randomUUID();
  // A VNC session has a short window in which the browser must open its WebSocket. A snapshot page keeps polling, so its
  // session lives for the idle timeout and `touchDisplaySession` extends it while frames are being fetched.
  const expiresAt = now + (input.config?.type === 'snapshot' ? idleTimeoutMs() : connectTtlSec() * 1000);
  const passwordEnc = sealPassword(input.password);
  const config = input.config ?? null;
  await rqlite.execute(
    `INSERT INTO display_sessions
       (id, user_id, server_id, vm_id, vm_name, protocol, host, port, password_enc, warning, permission, config, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.userId, input.serverId, input.vmId, input.vmName ?? null, input.protocol, input.host, input.port,
      passwordEnc, input.warning ?? null, input.permission, config ? JSON.stringify(config) : null,
      new Date(now).toISOString(), new Date(expiresAt).toISOString()],
  );
  // Opportunistic cleanup: nothing needs a row once it is closed and old.
  await pruneDisplaySessions(now).catch(() => undefined);
  return {
    id, userId: input.userId, serverId: input.serverId, vmId: input.vmId, vmName: input.vmName ?? null,
    protocol: input.protocol, host: input.host, port: input.port, ...(input.password ? { password: input.password } : {}),
    warning: input.warning ?? null, permission: input.permission, createdAt: now, expiresAt, closedAt: null, usedAt: null,
    config,
  };
}

export async function getDisplaySession(id: string): Promise<DisplaySession | null> {
  const rows = rowsToObjects(await rqlite.query('SELECT * FROM display_sessions WHERE id = ?', [id]));
  return rows.length ? rowToSession(rows[0]) : null;
}

/** Keep a polling snapshot session alive while the page is fetching frames. */
export async function touchDisplaySession(id: string, now = Date.now()): Promise<void> {
  await rqlite.execute(
    'UPDATE display_sessions SET expires_at = ? WHERE id = ? AND closed_at IS NULL',
    [new Date(now + idleTimeoutMs()).toISOString(), id],
  );
}

export async function closeDisplaySession(id: string): Promise<void> {
  await rqlite.execute('UPDATE display_sessions SET closed_at = ? WHERE id = ? AND closed_at IS NULL', [new Date().toISOString(), id]);
}

/** Delete rows that are closed or expired for more than an hour. */
export async function pruneDisplaySessions(now = Date.now()): Promise<void> {
  const cutoff = new Date(now - 60 * 60 * 1000).toISOString();
  await rqlite.execute('DELETE FROM display_sessions WHERE (closed_at IS NOT NULL AND closed_at < ?) OR expires_at < ?', [cutoff, cutoff]);
}
