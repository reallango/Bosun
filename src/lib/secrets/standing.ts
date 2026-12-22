/**
 * Standing grants: a person with Full access says, once and in advance, that a permission group may use a grant-only
 * sink (`terminal.send`) for secrets whose name matches a pattern. Unattended work can then use those secrets without
 * a person granting each use by hand, while the rule itself stays bounded: one group, one sink, one name pattern, at
 * most one server, at most 30 days.
 *
 * A standing grant never widens WHO may use a secret. Every other check in `resolveSecretRef` still applies (creator,
 * group, permission, expiry, max uses, rate limit); the grant only adds the sink for a matching secret when the
 * principal is a member of the grant's group. It is read from the database on every use and any read error means no
 * grant (fail closed). Values are never involved, so nothing here can return one.
 */
import crypto from 'crypto';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { membershipOf } from '@/lib/permissions/effective';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import type { TokenPayload } from '@/lib/auth/jwt';
import { SecretError } from './generate';
import { GRANT_ONLY_SINKS, isGrantOnlySink } from './sinks';

export const STANDING_GRANT_MAX_DAYS = 30;
export const STANDING_PATTERN_MAX = 120;

/**
 * A pattern is a secret name with `*` wildcards: the same charset and the same path rules, plus `*`. A bare `*` (or
 * any all-`*` pattern) is refused, so a grant always names at least one character of the secret it covers.
 */
const STANDING_PATTERN_RE = /^[a-z0-9*][a-z0-9._/*-]{0,119}$/;

export interface StandingGrant {
  id: string;
  group_id: string;
  /** Null only when the group has been deleted. */
  group_name: string | null;
  sink: string;
  name_pattern: string;
  server_id: string | null;
  expires_at: string;
  created_by: string;
  created_at: string;
}

export interface CreateStandingGrantOptions {
  principal: TokenPayload;
  ip?: string;
  /** A permission group name or id. */
  group: unknown;
  sink: unknown;
  namePattern: unknown;
  serverId?: unknown;
  days?: unknown;
}

function invalid(message: string): SecretError {
  return new SecretError(message, 400, 'VALIDATION');
}

/** A valid glob pattern for a secret name, or a validation error. */
export function checkStandingPattern(value: unknown): string {
  if (typeof value !== 'string') throw invalid('name_pattern is required');
  const pattern = value.trim();
  if (!pattern) throw invalid('name_pattern is required');
  if (pattern.length > STANDING_PATTERN_MAX) throw invalid(`name_pattern can be at most ${STANDING_PATTERN_MAX} characters`);
  if (!STANDING_PATTERN_RE.test(pattern)) {
    throw invalid('name_pattern may use lower-case letters, digits, dot, underscore, slash, dash and "*", and must start with a letter, digit or "*"');
  }
  if (/^\*+$/.test(pattern)) throw invalid('name_pattern cannot be only "*": name at least part of the secret name, e.g. "lab/*"');
  if (pattern.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    throw invalid('name_pattern path segments may not be empty, "." or ".."');
  }
  return pattern;
}

/** Does a secret name match a pattern? `*` matches any run of characters; everything else is literal. */
export function patternMatches(pattern: string, name: string): boolean {
  const source = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(name);
}

function timestampMs(value: string): number | null {
  const raw = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? at : null;
}

function isExpired(expiresAt: string, nowMs: number): boolean {
  const at = timestampMs(expiresAt);
  return at === null || at <= nowMs;
}

function rowToGrant(row: Record<string, unknown>, groupName?: string | null): StandingGrant {
  return {
    id: String(row.id),
    group_id: String(row.group_id),
    group_name: groupName === undefined ? null : groupName,
    sink: String(row.sink),
    name_pattern: String(row.name_pattern),
    server_id: row.server_id === null || row.server_id === undefined ? null : String(row.server_id),
    expires_at: String(row.expires_at),
    created_by: String(row.created_by),
    created_at: String(row.created_at ?? ''),
  };
}

const GRANT_COLUMNS = 'id, group_id, sink, name_pattern, server_id, expires_at, created_by, created_at';
const GRANT_COLUMNS_ALIASED = GRANT_COLUMNS.replace(/, /g, ', sg.');

/**
 * The id of a standing grant that lets this principal use this secret with this sink, or null. Read on every use and
 * fail closed: a database error is no grant.
 */
export async function standingGrantForUse(options: {
  principal: TokenPayload;
  sink: string;
  name: string;
  serverId?: string | null;
  nowMs?: number;
}): Promise<string | null> {
  if (!isGrantOnlySink(options.sink)) return null;
  try {
    const m = membershipOf(options.principal);
    const rows = rowsToObjects(await rqlite.query(
      `SELECT sg.id, sg.name_pattern, sg.server_id, sg.expires_at FROM secret_standing_grants sg
       JOIN ${m.table} m ON m.group_id = sg.group_id
       WHERE sg.sink = ? AND m.${m.column} = ?`,
      [options.sink, m.id],
    ));
    const now = options.nowMs ?? Date.now();
    for (const row of rows) {
      if (isExpired(String(row.expires_at), now)) continue;
      if (!patternMatches(String(row.name_pattern), options.name)) continue;
      const serverId = row.server_id === null || row.server_id === undefined ? null : String(row.server_id);
      if (serverId !== null && serverId !== (options.serverId ?? null)) continue;
      return String(row.id);
    }
    return null;
  } catch {
    return null;
  }
}

/** Only a signed-in person with Full access may change a standing grant; an API key can never. */
function requireFullAccess(principal: TokenPayload): void {
  if (principal.authType === 'api_key' || String(principal.userId).startsWith('apikey:')) {
    throw new SecretError('Only a signed-in person with Full access can manage a standing grant', 403, 'FORBIDDEN');
  }
  if (principal.role !== 'admin') {
    throw new SecretError('Only a person with Full access can manage a standing grant', 403, 'FORBIDDEN');
  }
}

async function resolveGroup(ref: string): Promise<{ id: string; name: string }> {
  for (const [sql, params] of [
    ['SELECT id, name FROM permission_groups WHERE id = ?', [ref]],
    ['SELECT id, name FROM permission_groups WHERE name = ?', [ref]],
  ] as const) {
    const row = rowsToObjects(await rqlite.query(sql, [...params]))[0];
    if (row) return { id: String(row.id), name: String(row.name) };
  }
  throw new SecretError(`Unknown permission group: "${ref}"`, 404, 'NOT_FOUND');
}

function serverIdOf(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw invalid('server_id must be a server id');
  return value;
}

function daysOf(value: unknown): number {
  const days = value === undefined || value === null || value === '' ? 1 : Number(value);
  if (!Number.isInteger(days) || days < 1 || days > STANDING_GRANT_MAX_DAYS) {
    throw invalid(`days must be a whole number from 1 to ${STANDING_GRANT_MAX_DAYS}`);
  }
  return days;
}

function sqlTimestamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function auditDetails(data: Record<string, unknown>): string {
  return JSON.stringify(data).slice(0, 500);
}

/**
 * Create a standing grant. Full access only, and the rule is bounded on every axis: a known grant-only sink, a group
 * that exists, a pattern that names at least one character, an optional server that exists, and 1..30 days.
 */
export async function createStandingGrant(options: CreateStandingGrantOptions): Promise<StandingGrant> {
  requireFullAccess(options.principal);
  if (!isGrantOnlySink(options.sink)) {
    throw invalid(`sink must be one of: ${GRANT_ONLY_SINKS.join(', ')}`);
  }
  const pattern = checkStandingPattern(options.namePattern);
  const days = daysOf(options.days);
  const serverId = serverIdOf(options.serverId);
  if (typeof options.group !== 'string' || !options.group.trim()) throw invalid('group is required');
  const group = await resolveGroup(options.group.trim());
  if (serverId) {
    const r = await rqlite.query('SELECT id FROM servers WHERE id = ?', [serverId]);
    if (!r.values?.length) throw new SecretError('Server not found', 404, 'NOT_FOUND');
  }

  const id = crypto.randomUUID();
  const expiresAt = sqlTimestamp(Date.now() + days * 86_400_000);
  await rqlite.execute(
    `INSERT INTO secret_standing_grants (id, group_id, sink, name_pattern, server_id, expires_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, group.id, options.sink, pattern, serverId, expiresAt, String(options.principal.userId)],
  );
  await logAudit({
    userId: options.principal.userId, serverId: serverId ?? undefined, action: AuditActions.SECRET_STANDING_GRANT_CREATE,
    status: 'success',
    details: auditDetails({ id, group: group.name, group_id: group.id, sink: options.sink, name_pattern: pattern, server_id: serverId, expires_at: expiresAt }),
    ...(options.ip ? { ipAddress: options.ip } : {}),
  });
  const row = rowsToObjects(await rqlite.query(
    `SELECT ${GRANT_COLUMNS} FROM secret_standing_grants WHERE id = ?`, [id],
  ))[0];
  return row
    ? { ...rowToGrant(row), group_name: group.name }
    : {
      id, group_id: group.id, group_name: group.name, sink: options.sink, name_pattern: pattern, server_id: serverId,
      expires_at: expiresAt, created_by: String(options.principal.userId), created_at: '',
    };
}

/**
 * Every standing grant, for the admin Settings page. Never a value: a grant names a pattern, not a secret.
 */
export async function listStandingGrants(): Promise<StandingGrant[]> {
  const rows = rowsToObjects(await rqlite.query(
    `SELECT sg.${GRANT_COLUMNS_ALIASED}, g.name AS group_name
     FROM secret_standing_grants sg LEFT JOIN permission_groups g ON g.id = sg.group_id
     ORDER BY sg.expires_at`,
  ));
  return rows.map(row => rowToGrant(row, row.group_name === null || row.group_name === undefined ? null : String(row.group_name)));
}

/**
 * The standing grants the caller may rely on: only those for groups it belongs to. Any authenticated principal may
 * call it, so an agent can see what it is allowed to do. A database error reads as an empty list.
 */
export async function listMyStandingGrants(principal: TokenPayload): Promise<StandingGrant[]> {
  try {
    const m = membershipOf(principal);
    const rows = rowsToObjects(await rqlite.query(
      `SELECT sg.${GRANT_COLUMNS_ALIASED}, g.name AS group_name
       FROM secret_standing_grants sg
       JOIN ${m.table} m ON m.group_id = sg.group_id
       LEFT JOIN permission_groups g ON g.id = sg.group_id
       WHERE m.${m.column} = ? ORDER BY sg.expires_at`,
      [m.id],
    ));
    const now = Date.now();
    return rows
      .filter(row => !isExpired(String(row.expires_at), now))
      .map(row => rowToGrant(row, row.group_name === null || row.group_name === undefined ? null : String(row.group_name)));
  } catch {
    return [];
  }
}

/** Delete a standing grant; it stops allowing a use at once. Full access only. */
export async function deleteStandingGrant(id: unknown, principal: TokenPayload, ip?: string): Promise<{ id: string }> {
  requireFullAccess(principal);
  if (typeof id !== 'string' || !id.trim()) throw invalid('A standing grant id is required');
  const grantId = id.trim();
  const row = rowsToObjects(await rqlite.query(
    `SELECT ${GRANT_COLUMNS} FROM secret_standing_grants WHERE id = ?`, [grantId],
  ))[0];
  if (!row) throw new SecretError('Standing grant not found', 404, 'NOT_FOUND');
  const grant = rowToGrant(row);
  const result = await rqlite.execute('DELETE FROM secret_standing_grants WHERE id = ?', [grantId]);
  if (Number(result.rows_affected ?? 0) === 0) throw new SecretError('Standing grant not found', 404, 'NOT_FOUND');
  await logAudit({
    userId: principal.userId, serverId: grant.server_id ?? undefined, action: AuditActions.SECRET_STANDING_GRANT_DELETE,
    status: 'success',
    details: auditDetails({ id: grant.id, group_id: grant.group_id, sink: grant.sink, name_pattern: grant.name_pattern, server_id: grant.server_id, expires_at: grant.expires_at }),
    ...(ip ? { ipAddress: ip } : {}),
  });
  return { id: grant.id };
}
