/**
 * POST { username, password }
 *  -> 200 { data: { user } } with session cookies, or, when the account has
 *     MFA, 200 { data: { mfa_required: true, challenge_id, method, email_sent? } }
 *     without cookies; finish with POST /api/auth/mfa.
 *  -> 401 INVALID_CREDENTIALS, 403 ACCOUNT_DISABLED, 429 RATE_LIMITED, 503 NO_QUORUM
 */
import { NextRequest, NextResponse } from 'next/server';
import { isNoQuorumError } from '@/lib/db/rqlite-client';
import crypto from 'crypto';
import { hashPassword, verifyPassword } from '@/lib/auth/password';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { beginLoginAttempt, settleLoginAttempt, IN_PROGRESS_RETRY_MS } from '@/lib/utils/rate-limiter';
import { clientIp, findUserByUsername, startSession } from '@/lib/auth/session';
import { createChallenge, startEmailChallenge } from '@/lib/auth/mfa';

let dummyHash: Promise<string> | undefined;

const INVALID ={ error: { message: 'Invalid username or password', code: 'INVALID_CREDENTIALS' } };

export async function POST(request: NextRequest) {
  let ip = '';
  let username: string | undefined;
  let started = false;
  let settled = false;
  // Settle the reserved slot exactly once; a path that reaches no verdict releases it.
  const settle = (failed: boolean) => {
    if (!started || settled) return;
    settled = true;
    settleLoginAttempt(ip, username, failed);
  };

  try {
    const body = await request.json().catch(() => ({}));
    const rawUsername = typeof body?.username === 'string' ? body.username : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    username = rawUsername || undefined;
    ip = clientIp(request);

    const rateLimit = beginLoginAttempt(ip, username);
    if (!rateLimit.allowed) {
      if (rateLimit.inProgress) {
        const retryAfterSec = Math.ceil((rateLimit.retryAfterMs ?? IN_PROGRESS_RETRY_MS) / 1000);
        return NextResponse.json(
          { error: { message: 'Too many sign-ins at the same moment, try again in a few seconds', code: 'RATE_LIMITED' } },
          { status: 429, headers: { 'Retry-After': String(retryAfterSec) } }
        );
      }
      const retryAfterSec = Math.ceil((rateLimit.retryAfterMs ?? 60_000) / 1000);
      return NextResponse.json(
        { error: { message: `Too many attempts, try again in ${Math.ceil(retryAfterSec / 60)} min`, code: 'RATE_LIMITED' } },
        { status: 429, headers: { 'Retry-After': String(retryAfterSec) } }
      );
    }
    started = true;

    const user = username ? await findUserByUsername(username) : null;
    if (!user) {
      // Spend the same scrypt time as for a real account (no user enumeration by timing).
      dummyHash ??= hashPassword(crypto.randomUUID());
      await verifyPassword(password || 'x', await dummyHash).catch(() => false);
      settle(true);
      await logAudit({ action: AuditActions.LOGIN_FAILED, details: `Unknown user: ${(username || '').slice(0, 100)}`, status: 'failure', ipAddress: ip });
      return NextResponse.json(INVALID, { status: 401 });
    }
    const valid = password ? await verifyPassword(password, user.password_hash) : false;
    if (!valid) {
      settle(true);
      await logAudit({ userId: user.id, action: AuditActions.LOGIN_FAILED, status: 'failure', ipAddress: ip });
      return NextResponse.json(INVALID, { status: 401 });
    }
    if (user.disabled) {
      settle(true);
      await logAudit({ userId: user.id, action: AuditActions.LOGIN_FAILED, details: 'Account disabled', status: 'failure', ipAddress: ip });
      return NextResponse.json({ error: { message: 'This account cannot sign in. Contact an administrator.', code: 'ACCOUNT_DISABLED' } }, { status: 403 });
    }
    settle(false);

    if (user.mfa_method === 'totp' || user.mfa_method === 'email') {
      if (user.mfa_method === 'totp') {
        const challenge = await createChallenge(user.id, 'totp');
        await logAudit({ userId: user.id, action: 'auth.mfa_challenge', details: 'totp', status: 'pending', ipAddress: ip });
        return NextResponse.json({ data: { mfa_required: true, challenge_id: challenge.id, method: 'totp' } });
      }
      const { challenge, sent } = await startEmailChallenge(user, 'email', 'login');
      await logAudit({ userId: user.id, action: 'auth.mfa_challenge', details: sent ? 'email code sent' : 'email code could not be sent', status: 'pending', ipAddress: ip });
      return NextResponse.json({ data: { mfa_required: true, challenge_id: challenge.id, method: 'email', email_sent: sent } });
    }

    return await startSession(request, user);
  } catch (error) {
    if (isNoQuorumError(error)) {
      return NextResponse.json({ error: { message: error.message, code: error.code } }, { status: 503 });
    }
    console.error('Login error:', error);
    return NextResponse.json({ error: { message: 'Internal server error', code: 'INTERNAL_ERROR' } }, { status: 500 });
  } finally {
    settle(false);
  }
}
