/**
 * Mapping a verified provider identity to a local Bosun account (guide 7.2).
 *
 * First sign-in links by verified email when exactly one account uses it;
 * after that the identity is locked to (issuer, subject) and the email is
 * never consulted again. Unknown people are refused: no auto-provisioning.
 */
import crypto from 'crypto';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { findUserById, type AuthUser } from '@/lib/auth/session';

export interface OidcIdentity {
  id: string;
  user_id: string;
  issuer: string;
  subject: string;
  email_at_link_time: string | null;
  created_at: string;
  last_login_at: string | null;
}

export type IdentityOutcome =
  | { kind: 'success'; user: AuthUser; linked: boolean; identityId: string }
  | { kind: 'disabled'; user?: AuthUser }
  | { kind: 'email_unverified' }
  | { kind: 'ambiguous' }
  | { kind: 'no_account'; email: string | null };

export interface VerifiedClaims {
  iss: string;
  sub: string;
  email: string | null;
  email_verified: boolean;
}

const IDENTITY_COLUMNS = 'id, user_id, issuer, subject, email_at_link_time, created_at, last_login_at';

export async function findIdentity(issuer: string, subject: string): Promise<OidcIdentity | null> {
  const rows = rowsToObjects(await rqlite.query(
    `SELECT ${IDENTITY_COLUMNS} FROM oidc_identities WHERE issuer = ? AND subject = ? LIMIT 1`, [issuer, subject]));
  return (rows[0] as unknown as OidcIdentity) || null;
}

/** Local accounts using `email`, case-insensitively, capped at two (enough to detect ambiguity). */
export async function findUsersByEmail(email: string): Promise<AuthUser[]> {
  const rows = rowsToObjects(await rqlite.query(
    `SELECT id, username, role, email, display_name, password_hash, disabled, mfa_method, totp_secret, totp_enabled,
            mfa_backup_codes, password_changed_at
       FROM users WHERE lower(email) = lower(?) LIMIT 2`, [email]));
  return rows.map(row => ({
    ...(row as unknown as AuthUser),
    disabled: Number(row.disabled) || 0,
    totp_enabled: Number(row.totp_enabled) || 0,
  }));
}

/**
 * Create the (issuer, subject) link. A concurrent first sign-in may win the
 * unique index: then the existing link is returned, but only if it points at
 * the same user.
 */
export async function linkIdentity(userId: string, issuer: string, subject: string, email: string | null): Promise<OidcIdentity> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  try {
    await rqlite.execute(
      `INSERT INTO oidc_identities (id, user_id, issuer, subject, email_at_link_time, created_at, last_login_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`, [id, userId, issuer, subject, email, now, now]);
    return { id, user_id: userId, issuer, subject, email_at_link_time: email, created_at: now, last_login_at: now };
  } catch (err) {
    const existing = await findIdentity(issuer, subject);
    if (existing && existing.user_id === userId) return existing;
    throw err;
  }
}

/** Is this provider identity already linked? Read-only (used by the test sign-in). */
export async function isIdentityLinked(issuer: string, subject: string): Promise<boolean> {
  return (await findIdentity(issuer, subject)) !== null;
}

export async function touchIdentity(id: string): Promise<void> {
  await rqlite.execute('UPDATE oidc_identities SET last_login_at = ? WHERE id = ?', [new Date().toISOString(), id]);
}

/** The account mapping itself (no writes except last_login_at, so callers can audit the outcome first). */
export async function mapIdentity(claims: VerifiedClaims): Promise<IdentityOutcome> {
  const existing = await findIdentity(claims.iss, claims.sub);
  if (existing) {
    const user = await findUserById(existing.user_id);
    if (!user) return { kind: 'no_account', email: claims.email };
    if (user.disabled) return { kind: 'disabled', user };
    await touchIdentity(existing.id);
    return { kind: 'success', user, linked: false, identityId: existing.id };
  }

  if (!claims.email || claims.email_verified !== true) return { kind: 'email_unverified' };
  const candidates = await findUsersByEmail(claims.email);
  if (candidates.length > 1) return { kind: 'ambiguous' };
  if (candidates.length === 0) return { kind: 'no_account', email: claims.email };
  const user = candidates[0];
  if (user.disabled) return { kind: 'disabled', user };

  const identity = await linkIdentity(user.id, claims.iss, claims.sub, claims.email);
  return { kind: 'success', user, linked: true, identityId: identity.id };
}
