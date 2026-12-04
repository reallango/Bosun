/**
 * Approve/Deny links sent to a phone. Only the SHA-256 of a token is stored (the token itself lives only in the URL
 * that was sent), one row per button. Using either button of a request, deciding it anywhere else, expiring it, or
 * turning the channel off all revoke the rest.
 */
import crypto from 'crypto';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';

export interface PhoneLinkRow {
  token_hash: string;
  request_id: string;
  action: 'approve' | 'deny';
  decide_as_user_id: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  revoked: number;
  attempts: number;
  sent_at: string | null;
}

export function hashPhoneToken(raw: string): string {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

export async function getPhoneLink(tokenHash: string): Promise<PhoneLinkRow | null> {
  const row = rowsToObjects(await rqlite.query(
    `SELECT token_hash, request_id, action, decide_as_user_id, created_at, expires_at, used_at, revoked, attempts, sent_at
     FROM phone_links WHERE token_hash = ?`,
    [tokenHash],
  ))[0];
  if (!row) return null;
  return { ...(row as unknown as PhoneLinkRow), revoked: Number(row.revoked) || 0, attempts: Number(row.attempts) || 0 };
}

/** Revoke every outstanding link of one request (a decision anywhere, expiry, or cancellation). */
export async function revokePhoneLinksForRequest(requestId: string): Promise<void> {
  await rqlite.execute('UPDATE phone_links SET revoked = 1 WHERE request_id = ? AND revoked = 0', [requestId]).catch(() => undefined);
}

/** Mark every link of a request used (single use: pressing either button kills both). */
export async function markPhoneLinksUsed(requestId: string, at = new Date().toISOString()): Promise<void> {
  await rqlite.execute('UPDATE phone_links SET used_at = ? WHERE request_id = ? AND used_at IS NULL', [at, requestId]);
}

/** Revoke every outstanding link (the settings button and turning the channel off). */
export async function revokeAllPhoneLinks(): Promise<number> {
  const r = await rqlite.execute('UPDATE phone_links SET revoked = 1 WHERE revoked = 0 AND used_at IS NULL', []);
  return Number(r.rows_affected ?? 0);
}

export async function revokePhoneLink(tokenHash: string): Promise<void> {
  await rqlite.execute('UPDATE phone_links SET revoked = 1 WHERE token_hash = ?', [tokenHash]);
}

/** Count one failed code attempt on a token and return the new count. */
export async function recordPhoneLinkAttempt(tokenHash: string): Promise<number> {
  await rqlite.execute('UPDATE phone_links SET attempts = attempts + 1 WHERE token_hash = ?', [tokenHash]);
  const r = await rqlite.query('SELECT attempts FROM phone_links WHERE token_hash = ?', [tokenHash]);
  return Number(r.values?.[0]?.[0] ?? 0);
}
