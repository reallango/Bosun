/**
 * Secret handles: values an AI (or a script) can use without ever seeing them.
 *
 * A row holds the value encrypted with Bosun's master key and a small use policy. The only way a value leaves this
 * module is `revealSecret` (a signed-in user, audited) and `resolveSecretRef` (a core-approved sink). No list, create
 * or delete response carries the value, and no error message carries it either.
 *
 * The threat model is honest: a handle keeps the value out of AI conversations, request logs and tool responses. It
 * does not stop an actor who controls the console the value was typed into from reading it back (for example by
 * typing it into a text editor and taking a screenshot). That is why every sink is added here deliberately, why a
 * secret is limited to one server when an API key may use it, and why every use is audited and rate limited.
 */
import crypto from 'crypto';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { decrypt, encrypt } from '@/lib/crypto/keys';
import { getMasterKey } from '@/lib/secrets';
import { hasPermission } from '@/lib/permissions/authorize';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { notify } from '@/lib/notifications/store';
import type { TokenPayload } from '@/lib/auth/jwt';
import {
  SecretError, checkManualSecretValue, checkSecretCharset, checkSecretLength, checkSecretName,
  generateSecretValue, parseSecretRef,
} from './generate';

/**
 * The fixed sink allowlist. Adding one is a deliberate security decision: the sink's output must not be readable
 * back by the caller. A console can be read back by whoever controls it, but the value is already inside that VM;
 * a command, file, URL or stack env can be read back by the AI itself, so those are refused.
 */
export const SECRET_SINKS = Object.freeze(['display.type', 'terminal.send'] as const);
export type SecretSink = (typeof SECRET_SINKS)[number];

/** Sinks every new secret may use. */
export const DEFAULT_SECRET_SINKS: readonly SecretSink[] = Object.freeze(['display.type'] as SecretSink[]);

/**
 * Sinks that are off until a person grants them for a limited time. A shell session can read a typed value back
 * (history, `echo`, an editor), so `terminal.send` also needs the terminal to be sitting at a password prompt and masks
 * the value in everything it returns (see `src/lib/terminal/mcp-sessions.ts`). The grant is stored in `allowed_sinks`
 * as `<sink>@<ISO expiry>`, so the column keeps its shape and older versions simply ignore the entry.
 */
export const GRANT_ONLY_SINKS: readonly SecretSink[] = Object.freeze(['terminal.send'] as SecretSink[]);
export const SINK_GRANT_MAX_HOURS = 24;

export interface SinkGrant { sink: string; expires_at: string }

/** The time-limited grants in a row's sink list that have not run out. */
export function activeSinkGrants(sinks: readonly string[], nowMs: number = Date.now()): SinkGrant[] {
  const out: SinkGrant[] = [];
  for (const entry of sinks) {
    const at = entry.indexOf('@');
    if (at < 1) continue;
    const sink = entry.slice(0, at);
    const until = Date.parse(entry.slice(at + 1));
    if ((GRANT_ONLY_SINKS as readonly string[]).includes(sink) && Number.isFinite(until) && until > nowMs) {
      out.push({ sink, expires_at: new Date(until).toISOString() });
    }
  }
  return out;
}

/** Plain sinks plus the grants still in force; an expired or unknown grant is dropped. */
export function effectiveSinks(sinks: readonly string[], nowMs: number = Date.now()): string[] {
  const plain = sinks.filter(s => !s.includes('@') && !(GRANT_ONLY_SINKS as readonly string[]).includes(s));
  return [...plain, ...activeSinkGrants(sinks, nowMs).map(g => g.sink)];
}

export function isSecretSink(value: unknown): value is SecretSink {
  return typeof value === 'string' && (SECRET_SINKS as readonly string[]).includes(value);
}

export const SECRET_RATE_PER_MINUTE = 5;
export const SECRET_RATE_PER_HOUR = 30;
export const SECRET_DENIAL_ALERT_AFTER = 3;
export const SECRET_DENIAL_WINDOW_MS = 10 * 60_000;

export type SecretUseBy = 'creator' | 'any_with_permission';

export interface SecretPrincipal {
  type: 'user' | 'api_key';
  id: string;
  name: string;
}

export interface SecretRecord {
  id: string;
  name: string;
  valueEnc: string;
  description: string | null;
  serverId: string | null;
  createdBy: SecretPrincipal | null;
  allowedSinks: string[];
  useBy: SecretUseBy;
  maxUses: number | null;
  useCount: number;
  notifyOnUse: boolean;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export interface SecretMeta {
  name: string;
  description: string | null;
  server_id: string | null;
  created_by: SecretPrincipal | null;
  allowed_sinks: string[];
  /** Time-limited grants in force (for example `terminal.send`), each with the moment it runs out. */
  sink_grants: SinkGrant[];
  use_by: SecretUseBy;
  max_uses: number | null;
  use_count: number;
  notify_on_use: boolean;
  expires_at: string | null;
  /** True once `expires_at` has passed; the secret is refused at use but kept for the grace period. */
  expired: boolean;
  /** When cleanup may delete an expired secret (`expires_at` + grace), or null when it never expires. */
  purge_at: string | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  length: number | null;
}

export interface ResolvedSecret {
  name: string;
  value: string;
  length: number;
}

export interface SecretUseOptions {
  sink: string;
  serverId?: string | null;
  target?: string | null;
  principal: TokenPayload;
  ip?: string;
}

export interface CreateSecretOptions {
  principal: TokenPayload;
  ip?: string;
  name: unknown;
  /** A value entered by a person. Omit it to generate one. */
  value?: unknown;
  length?: unknown;
  charset?: unknown;
  serverId?: unknown;
  description?: unknown;
  useBy?: unknown;
  maxUses?: unknown;
  notifyOnUse?: unknown;
  /** Optional lifetime in hours (1..8760). Omit for a secret that does not expire. */
  expiresInHours?: unknown;
}

const SELECT_COLUMNS = `id, name, value_enc, description, server_id, created_by, allowed_sinks, use_by,
  max_uses, use_count, notify_on_use, expires_at, created_at, updated_at, last_used_at`;

function masterKey(): string {
  const key = getMasterKey() as string | null | undefined;
  if (!key) throw new SecretError('The master key is not available, so secrets cannot be read or written.', 503, 'NO_MASTER_KEY');
  return key;
}

export function principalInfo(principal: TokenPayload): SecretPrincipal {
  const apiKey = principal.authType === 'api_key' || String(principal.userId).startsWith('apikey:');
  const id = String(principal.userId);
  return { type: apiKey ? 'api_key' : 'user', id, name: String(principal.username || id) };
}

function parseCreatedBy(raw: unknown): SecretPrincipal | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (typeof p.id !== 'string') return null;
    return { type: p.type === 'api_key' ? 'api_key' : 'user', id: p.id, name: typeof p.name === 'string' ? p.name : p.id };
  } catch {
    return null;
  }
}

function parseSinks(raw: unknown): string[] {
  // Fail closed: a row whose policy cannot be read must not become usable everywhere.
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function rowToRecord(row: Record<string, unknown>): SecretRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    valueEnc: String(row.value_enc),
    description: row.description === null || row.description === undefined ? null : String(row.description),
    serverId: row.server_id === null || row.server_id === undefined ? null : String(row.server_id),
    createdBy: parseCreatedBy(row.created_by),
    allowedSinks: parseSinks(row.allowed_sinks),
    useBy: row.use_by === 'any_with_permission' ? 'any_with_permission' : 'creator',
    maxUses: row.max_uses === null || row.max_uses === undefined ? null : Number(row.max_uses),
    useCount: Number(row.use_count ?? 0),
    notifyOnUse: Number(row.notify_on_use ?? 0) === 1,
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : String(row.expires_at),
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
    lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : String(row.last_used_at),
  };
}

function lengthOf(valueEnc: string): number | null {
  try { return decrypt(valueEnc, masterKey()).length; } catch { return null; }
}

function metaOf(record: SecretRecord, length: number | null): SecretMeta {
  return {
    name: record.name,
    description: record.description,
    server_id: record.serverId,
    created_by: record.createdBy,
    allowed_sinks: effectiveSinks(record.allowedSinks),
    sink_grants: activeSinkGrants(record.allowedSinks),
    use_by: record.useBy,
    max_uses: record.maxUses,
    use_count: record.useCount,
    notify_on_use: record.notifyOnUse,
    expires_at: isoTimestamp(record.expiresAt),
    expired: isExpired(record),
    purge_at: isoTimestamp(purgeAtOf(record)),
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    last_used_at: record.lastUsedAt,
    length,
  };
}

async function fetchSecret(name: string): Promise<SecretRecord | null> {
  const result = await rqlite.query(`SELECT ${SELECT_COLUMNS} FROM secrets WHERE name = ?`, [name]);
  const row = rowsToObjects(result)[0];
  return row ? rowToRecord(row) : null;
}

function samePrincipal(a: SecretPrincipal | null, b: SecretPrincipal): boolean {
  return !!a && a.type === b.type && a.id === b.id;
}

async function requireSecretPermission(principal: TokenPayload, permission: string, serverId: string | null): Promise<void> {
  if (!(await hasPermission(principal, permission, serverId ?? undefined))) {
    const label = permission === 'secrets.manage' ? 'Manage and reveal secrets' : 'Generate and use secrets';
    throw new SecretError(`Not permitted: requires the "${label}" permission${serverId ? ' on this server' : ' for all servers'}`, 403, 'FORBIDDEN');
  }
}

function auditDetails(data: Record<string, unknown>): string {
  return JSON.stringify(data).slice(0, 500);
}

async function recordUseEvent(
  secretId: string,
  options: SecretUseOptions,
  principal: SecretPrincipal,
  outcome: 'success' | 'denied',
  reason?: string,
): Promise<void> {
  await rqlite.execute(
    `INSERT INTO secret_uses (id, secret_id, used_at, sink, server_id, target, principal, outcome, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [crypto.randomUUID(), secretId, Date.now(), String(options.sink ?? ''), options.serverId ?? null,
      options.target ?? null, JSON.stringify(principal), outcome, reason ?? null],
  );
}

async function auditUseDenied(name: string, options: SecretUseOptions, principal: SecretPrincipal, reason: string): Promise<void> {
  await logAudit({
    userId: principal.id, serverId: options.serverId ?? undefined, action: AuditActions.SECRET_USE_DENIED, status: 'failure',
    details: auditDetails({ name, sink: options.sink, reason, principal, target: options.target ?? null }),
    ...(options.ip ? { ipAddress: options.ip } : {}),
  });
}

async function maybeAlertRepeatedDenials(record: SecretRecord): Promise<void> {
  try {
    const since = Date.now() - SECRET_DENIAL_WINDOW_MS;
    const r = await rqlite.query(
      "SELECT COUNT(*) FROM secret_uses WHERE secret_id = ? AND outcome = 'denied' AND used_at >= ?",
      [record.id, since],
    );
    const count = Number(r.values?.[0]?.[0] ?? 0);
    if (count < SECRET_DENIAL_ALERT_AFTER) return;
    await notify({
      kind: 'alert', severity: 'warning',
      title: `Repeated attempts to use secret ${record.name}`,
      message: `${count} attempts to use secret "${record.name}" were refused in the last 10 minutes. Check Settings → Audit log for the caller, sink and server.`,
      link: '/settings/audit-log', audience: 'admin', serverId: record.serverId,
      dedupeKey: `secret-denied:${record.id}:${Math.floor(Date.now() / SECRET_DENIAL_WINDOW_MS)}`,
    });
  } catch {
    // A notification must never change the outcome of the use.
  }
}

async function deny(record: SecretRecord, options: SecretUseOptions, principal: SecretPrincipal, reason: string, message: string, status = 403): Promise<never> {
  try { await recordUseEvent(record.id, options, principal, 'denied', reason); } catch { /* the denial still stands */ }
  await auditUseDenied(record.name, options, principal, reason);
  await maybeAlertRepeatedDenials(record);
  throw new SecretError(message, status, 'SECRET_USE_DENIED');
}

async function notifyUse(record: SecretRecord, options: SecretUseOptions, principal: SecretPrincipal): Promise<void> {
  if (!record.notifyOnUse) return;
  const creator = record.createdBy;
  try {
    await notify({
      kind: 'alert', severity: 'info',
      title: `Secret used: ${record.name}`,
      message: `${principal.name} used secret "${record.name}" in ${options.sink}${options.serverId ? ` on server ${options.serverId}` : ''}${options.target ? ` (${options.target})` : ''}.`,
      link: '/settings/secrets', serverId: record.serverId,
      ...(creator?.type === 'user' && creator.id ? { recipientUserId: creator.id } : { audience: 'admin' as const }),
    });
  } catch {
    // A notification must never change the outcome of a use that already happened.
  }
}

async function withinRateLimit(record: SecretRecord): Promise<boolean> {
  const now = Date.now();
  const [minute, hour] = await Promise.all([
    rqlite.query("SELECT COUNT(*) FROM secret_uses WHERE secret_id = ? AND outcome = 'success' AND used_at >= ?", [record.id, now - 60_000]),
    rqlite.query("SELECT COUNT(*) FROM secret_uses WHERE secret_id = ? AND outcome = 'success' AND used_at >= ?", [record.id, now - 3_600_000]),
  ]);
  return Number(minute.values?.[0]?.[0] ?? 0) < SECRET_RATE_PER_MINUTE
    && Number(hour.values?.[0]?.[0] ?? 0) < SECRET_RATE_PER_HOUR;
}

function descriptionOf(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new SecretError('description must be text');
  const text = value.trim();
  if (text.length > 500) throw new SecretError('description can be at most 500 characters');
  return text || null;
}

function serverIdOf(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw new SecretError('server_id must be a server id');
  return value;
}

function parseUsePolicy(value: unknown, principal: SecretPrincipal): SecretUseBy {
  if (value === undefined || value === null || value === '') return 'creator';
  if (value !== 'creator' && value !== 'any_with_permission') throw new SecretError('use_by must be "creator" or "any_with_permission"');
  if (value === 'any_with_permission' && principal.type === 'api_key') {
    throw new SecretError('Only a signed-in user can let other principals use a secret', 403, 'FORBIDDEN');
  }
  return value;
}

function maxUsesOf(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100_000) throw new SecretError('max_uses must be a whole number from 1 to 100000');
  return n;
}

export const SECRET_MAX_EXPIRY_HOURS = 8760;
/** How long an expired secret is kept before cleanup deletes it. It is refused at use for the whole period. */
export const SECRET_EXPIRY_GRACE_DAYS = 7;
const SECRET_EXPIRY_GRACE_MS = SECRET_EXPIRY_GRACE_DAYS * 86_400_000;

function expiresInHoursOf(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > SECRET_MAX_EXPIRY_HOURS) {
    throw new SecretError(`expires_in_hours must be a whole number from 1 to ${SECRET_MAX_EXPIRY_HOURS}`);
  }
  return n;
}

/** PATCH validation: an explicit number of hours, or null to remove the expiry. Omitted is an error. */
function expiryUpdateOf(value: unknown): number | null {
  if (value === null) return null;
  if (value === undefined || value === '') {
    throw new SecretError(`expires_in_hours is required: a whole number from 1 to ${SECRET_MAX_EXPIRY_HOURS}, or null to remove the expiry`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > SECRET_MAX_EXPIRY_HOURS) {
    throw new SecretError(`expires_in_hours must be a whole number from 1 to ${SECRET_MAX_EXPIRY_HOURS}, or null to remove the expiry`);
  }
  return n;
}

/** The format SQLite's `CURRENT_TIMESTAMP` uses (UTC, second precision), so comparisons are lexicographic. */
function sqlTimestamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function timestampMs(value: string): number | null {
  const raw = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? at : null;
}

/** Normalise an rqlite RFC 3339 or SQLite timestamp for audit details and API output. */
export function isoTimestamp(value: string | null): string | null {
  if (value === null) return null;
  const at = timestampMs(value);
  return at === null ? value : `${new Date(at).toISOString().slice(0, 19)}Z`;
}

function isExpired(record: SecretRecord): boolean {
  if (!record.expiresAt) return false;
  const at = timestampMs(record.expiresAt);
  return at !== null && at <= Date.now();
}

function purgeAtOf(record: SecretRecord): string | null {
  if (!record.expiresAt) return null;
  const at = timestampMs(record.expiresAt);
  return at === null ? null : sqlTimestamp(at + SECRET_EXPIRY_GRACE_MS);
}

/**
 * Delete only secrets whose grace period has passed. An expired secret is refused at use immediately, but stays
 * listed for SECRET_EXPIRY_GRACE_DAYS so a person can restore it. Each row is deleted with a compare-and-delete so
 * concurrent listings audit only the winner.
 */
async function purgeExpiredSecrets(): Promise<void> {
  try {
    const cutoff = sqlTimestamp(Date.now() - SECRET_EXPIRY_GRACE_MS);
    const rows = rowsToObjects(await rqlite.query(
      'SELECT id, name, server_id, created_by, value_enc, expires_at FROM secrets WHERE expires_at IS NOT NULL AND expires_at <= ?',
      [cutoff],
    ));
    for (const row of rows) {
      const result = await rqlite.execute(
        'DELETE FROM secrets WHERE id = ? AND expires_at IS NOT NULL AND expires_at <= ?',
        [row.id, cutoff],
      );
      if (!result.rows_affected) continue;
      await logAudit({
        serverId: row.server_id ? String(row.server_id) : undefined,
        action: AuditActions.SECRET_EXPIRE,
        status: 'success',
        details: auditDetails({
          name: String(row.name),
          length: lengthOf(String(row.value_enc)),
          expires_at: isoTimestamp(String(row.expires_at)),
          created_by: parseCreatedBy(row.created_by),
          grace_days: SECRET_EXPIRY_GRACE_DAYS,
        }),
      });
    }
  } catch {
    // Cleanup is best effort: listing must still work if it fails.
  }
}

/** Create a secret (generate or manual). Returns its metadata and length, never its value. */
export async function createSecret(options: CreateSecretOptions): Promise<SecretMeta> {
  const principal = principalInfo(options.principal);
  const name = checkSecretName(options.name);
  const serverId = serverIdOf(options.serverId);
  const description = descriptionOf(options.description);
  const useBy = parseUsePolicy(options.useBy, principal);
  const maxUses = maxUsesOf(options.maxUses);
  const notifyOnUse = options.notifyOnUse === true;
  const expiresInHours = expiresInHoursOf(options.expiresInHours);
  const expiresAt = expiresInHours === null ? null : sqlTimestamp(Date.now() + expiresInHours * 3_600_000);
  if (useBy === 'any_with_permission' && !serverId) {
    throw new SecretError('A secret that other principals may use must be limited to a server');
  }
  if (serverId) {
    const r = await rqlite.query('SELECT id FROM servers WHERE id = ?', [serverId]);
    if (!r.values?.length) throw new SecretError('Server not found', 404, 'NOT_FOUND');
  }
  await requireSecretPermission(options.principal, 'secrets.use', serverId);

  const generated = options.value === undefined || options.value === null;
  const value = generated
    ? generateSecretValue(checkSecretLength(options.length), checkSecretCharset(options.charset))
    : checkManualSecretValue(options.value);

  const id = crypto.randomUUID();
  try {
    await rqlite.execute(
      `INSERT INTO secrets (id, name, value_enc, description, server_id, created_by, allowed_sinks, use_by, max_uses, use_count, notify_on_use, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [id, name, encrypt(value, masterKey()), description, serverId, JSON.stringify(principal),
        JSON.stringify([...DEFAULT_SECRET_SINKS]), useBy, maxUses, notifyOnUse ? 1 : 0, expiresAt],
    );
  } catch (err) {
    if (/unique|constraint/i.test(err instanceof Error ? err.message : String(err))) {
      throw new SecretError(`A secret named "${name}" already exists`, 409, 'CONFLICT');
    }
    throw err;
  }
  await logAudit({
    userId: principal.id, serverId: serverId ?? undefined,
    action: generated ? AuditActions.SECRET_GENERATE : AuditActions.SECRET_CREATE, status: 'success',
    details: auditDetails({ name, server_id: serverId, use_by: useBy, length: value.length, expires_at: isoTimestamp(expiresAt) }),
    ...(options.ip ? { ipAddress: options.ip } : {}),
  });
  const record = await fetchSecret(name);
  return metaOf(record ?? {
    id, name, valueEnc: '', description, serverId, createdBy: principal, allowedSinks: [...DEFAULT_SECRET_SINKS],
    useBy, maxUses, useCount: 0, notifyOnUse, expiresAt, createdAt: '', updatedAt: '', lastUsedAt: null,
  }, value.length);
}

/** Names and policy of the secrets this principal may see. Never the values. */
export async function listSecrets(principal: TokenPayload): Promise<SecretMeta[]> {
  await purgeExpiredSecrets();
  const rows = rowsToObjects(await rqlite.query(`SELECT ${SELECT_COLUMNS} FROM secrets ORDER BY name COLLATE NOCASE`));
  const out: SecretMeta[] = [];
  for (const row of rows) {
    const record = rowToRecord(row);
    const serverId = record.serverId;
    const allowed = principal.role === 'admin'
      || await hasPermission(principal, 'secrets.use', serverId ?? undefined)
      || await hasPermission(principal, 'secrets.manage', serverId ?? undefined);
    if (allowed) out.push(metaOf(record, lengthOf(record.valueEnc)));
  }
  return out;
}

export async function deleteSecret(name: unknown, principal: TokenPayload, ip?: string): Promise<SecretMeta> {
  const parsed = parseSecretRef(name);
  const record = await fetchSecret(parsed);
  if (!record) throw new SecretError('Secret not found', 404, 'NOT_FOUND');
  const caller = principalInfo(principal);
  let deletedAs: 'creator' | 'manager';
  if (samePrincipal(record.createdBy, caller) && await hasPermission(principal, 'secrets.use', record.serverId ?? undefined)) {
    deletedAs = 'creator';
  } else {
    await requireSecretPermission(principal, 'secrets.manage', record.serverId);
    deletedAs = 'manager';
  }
  const length = lengthOf(record.valueEnc);
  await rqlite.execute('DELETE FROM secrets WHERE id = ?', [record.id]);
  await logAudit({
    userId: principal.userId, serverId: record.serverId ?? undefined, action: AuditActions.SECRET_DELETE, status: 'success',
    details: auditDetails({ name: record.name, length, principal: caller, deleted_as: deletedAs }),
    ...(ip ? { ipAddress: ip } : {}),
  });
  return metaOf(record, length);
}

/**
 * Change a secret's expiry. The creator may do it with `secrets.use` for the secret's scope; anyone else needs
 * `secrets.manage`. A null value removes the expiry. Works before expiry and during the grace period (restore).
 */
export async function updateSecretExpiry(name: unknown, expiresInHours: unknown, principal: TokenPayload, ip?: string): Promise<SecretMeta> {
  const parsed = parseSecretRef(name);
  const record = await fetchSecret(parsed);
  if (!record) throw new SecretError('Secret not found', 404, 'NOT_FOUND');
  const hours = expiryUpdateOf(expiresInHours);
  const caller = principalInfo(principal);
  let updatedAs: 'creator' | 'manager';
  if (samePrincipal(record.createdBy, caller) && await hasPermission(principal, 'secrets.use', record.serverId ?? undefined)) {
    updatedAs = 'creator';
  } else {
    await requireSecretPermission(principal, 'secrets.manage', record.serverId);
    updatedAs = 'manager';
  }
  const newExpiresAt = hours === null ? null : sqlTimestamp(Date.now() + hours * 3_600_000);
  await rqlite.execute('UPDATE secrets SET expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [newExpiresAt, record.id]);
  const length = lengthOf(record.valueEnc);
  await logAudit({
    userId: principal.userId, serverId: record.serverId ?? undefined, action: AuditActions.SECRET_UPDATE, status: 'success',
    details: auditDetails({
      name: record.name, old_expires_at: isoTimestamp(record.expiresAt), new_expires_at: isoTimestamp(newExpiresAt), principal: caller, as: updatedAs,
    }),
    ...(ip ? { ipAddress: ip } : {}),
  });
  const updated = await fetchSecret(record.name);
  return metaOf(updated ?? { ...record, expiresAt: newExpiresAt }, length);
}

/**
 * Grant (or revoke) a time-limited sink on a secret. Only a signed-in person with `secrets.manage` may do it: an API key
 * (the AI) can never grant itself a sink. A grant lasts 1..24 hours, replaces an earlier one for the same sink, and is
 * audited as `secret.update`. Revoking removes it at once.
 */
export async function setSecretSinkGrant(
  name: unknown, sink: unknown, hours: number | null, principal: TokenPayload, ip?: string,
): Promise<SecretMeta> {
  const parsed = parseSecretRef(name);
  const record = await fetchSecret(parsed);
  if (!record) throw new SecretError('Secret not found', 404, 'NOT_FOUND');
  if (typeof sink !== 'string' || !(GRANT_ONLY_SINKS as readonly string[]).includes(sink)) {
    throw new SecretError(`sink must be one of: ${GRANT_ONLY_SINKS.join(', ')}`);
  }
  const caller = principalInfo(principal);
  if (caller.type === 'api_key') throw new SecretError('Only a signed-in person can grant a secret a new use', 403, 'FORBIDDEN');
  await requireSecretPermission(principal, 'secrets.manage', record.serverId);
  if (hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > SINK_GRANT_MAX_HOURS)) {
    throw new SecretError(`hours must be a whole number from 1 to ${SINK_GRANT_MAX_HOURS}`);
  }
  const kept = record.allowedSinks.filter(e => e !== sink && !e.startsWith(`${sink}@`));
  const until = hours === null ? null : new Date(Date.now() + hours * 3_600_000).toISOString();
  const next = until === null ? kept : [...kept, `${sink}@${until}`];
  await rqlite.execute('UPDATE secrets SET allowed_sinks = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [JSON.stringify(next), record.id]);
  await logAudit({
    userId: principal.userId, serverId: record.serverId ?? undefined, action: AuditActions.SECRET_UPDATE, status: 'success',
    details: auditDetails({ name: record.name, sink, granted_until: until, revoked: until === null, principal: caller }),
    ...(ip ? { ipAddress: ip } : {}),
  });
  const updated = await fetchSecret(record.name);
  return metaOf(updated ?? { ...record, allowedSinks: next }, lengthOf(record.valueEnc));
}

/** Reveal a value to a signed-in user with `secrets.manage`. API keys are always refused. */
export async function revealSecret(name: unknown, principal: TokenPayload, ip?: string): Promise<{ name: string; value: string; length: number }> {
  if (principalInfo(principal).type !== 'user') {
    throw new SecretError('API keys cannot reveal a secret; sign in to the web UI instead', 403, 'API_KEY_NOT_ALLOWED');
  }
  const parsed = parseSecretRef(name);
  const record = await fetchSecret(parsed);
  if (!record) throw new SecretError('Secret not found', 404, 'NOT_FOUND');
  await requireSecretPermission(principal, 'secrets.manage', record.serverId);
  const value = decrypt(record.valueEnc, masterKey());
  await logAudit({
    userId: principal.userId, serverId: record.serverId ?? undefined, action: AuditActions.SECRET_REVEAL, status: 'success',
    details: auditDetails({ name: record.name, length: value.length, expired: isExpired(record) }), ...(ip ? { ipAddress: ip } : {}),
  });
  return { name: record.name, value, length: value.length };
}

/**
 * Resolve a handle for one of the approved sinks. Every refusal is recorded (`secret.use_denied`) and audited; every
 * success is recorded (`secret.use`), counted for the use cap and rate limit, and may notify the creator.
 */
export async function resolveSecretRef(ref: unknown, options: SecretUseOptions): Promise<ResolvedSecret> {
  const principal = principalInfo(options.principal);
  const name = parseSecretRef(ref);
  const record = await fetchSecret(name);
  if (!record) {
    await auditUseDenied(name, options, principal, 'not_found');
    throw new SecretError('Secret not found', 404, 'NOT_FOUND');
  }
  if (!isSecretSink(options.sink) || !effectiveSinks(record.allowedSinks).includes(options.sink)) {
    const needsGrant = (GRANT_ONLY_SINKS as readonly string[]).includes(String(options.sink));
    return deny(record, options, principal, 'sink', needsGrant
      ? `This secret cannot be used here: ${options.sink} needs a current grant from a person with "Manage and reveal secrets".`
      : 'This secret cannot be used here (sink not allowed).');
  }
  if (isExpired(record)) {
    return deny(record, options, principal, 'expired', 'This secret has expired. Create a new one.');
  }
  if (record.useBy === 'creator' && !samePrincipal(record.createdBy, principal)) {
    return deny(record, options, principal, 'principal', 'Only the principal that created this secret may use it.');
  }
  if (principal.type === 'api_key' && !record.serverId) {
    return deny(record, options, principal, 'server_required', 'An API key can only use a secret that is limited to a server.');
  }
  if (record.serverId && record.serverId !== (options.serverId ?? null)) {
    return deny(record, options, principal, 'server', 'This secret can only be used on its own server.');
  }
  if (!(await hasPermission(options.principal, 'secrets.use', record.serverId ?? undefined))) {
    return deny(record, options, principal, 'permission', 'Not permitted: requires the "Generate and use secrets" permission.');
  }
  if (record.maxUses !== null && record.useCount >= record.maxUses) {
    return deny(record, options, principal, 'max_uses', 'This secret has reached its maximum number of uses.');
  }
  if (!(await withinRateLimit(record))) {
    return deny(record, options, principal, 'rate_limit', 'Too many uses of this secret; try again later.', 429);
  }

  const value = decrypt(record.valueEnc, masterKey());
  const updated = await rqlite.execute(
    `UPDATE secrets SET use_count = use_count + 1, last_used_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND (max_uses IS NULL OR use_count < max_uses)`,
    [record.id],
  );
  if (Number(updated.rows_affected ?? 0) === 0) {
    return deny(record, options, principal, 'max_uses', 'This secret has reached its maximum number of uses.');
  }
  await recordUseEvent(record.id, options, principal, 'success');
  await logAudit({
    userId: principal.id, serverId: options.serverId ?? undefined, action: AuditActions.SECRET_USE, status: 'success',
    details: auditDetails({ name: record.name, sink: options.sink, server_id: options.serverId ?? null, target: options.target ?? null, principal }),
    ...(options.ip ? { ipAddress: options.ip } : {}),
  });
  await notifyUse(record, options, principal);
  return { name: record.name, value, length: value.length };
}

export { secretHandle, parseSecretRef, generateSecretValue, SecretError } from './generate';
export { SECRET_DEFAULT_LENGTH, SECRET_DEFAULT_CHARSET, SECRET_MAX_MANUAL_LENGTH } from './generate';
