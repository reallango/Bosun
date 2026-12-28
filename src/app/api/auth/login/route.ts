/**
 * POST { username, password }
 *  -> 200 { data: { user } } with session cookies, or, when the account has
 *     MFA, 200 { data: { mfa_required: true, challenge_id, method, email_sent? } }
 *     without cookies; finish with POST /api/auth/mfa.
 *  -> 401 INVALID_CREDENTIALS, 403 ACCOUNT_DISABLED, 429 RATE_LIMITED, 503 NO_QUORUM
 *
 * A correctly signed known-device cookie for this account selects its own
 * 5/15-minute bucket (30-minute lockout), so a lockout caused by other people
 * behind the same address does not block a browser that signed in before.
 * The device bucket is checked before the database and the scrypt check. Its
 * failures also count on the address and account buckets, so the totals stay
 * within today's limits.
 */
import { NextRequest, NextResponse } from 'next/server';
import { isNoQuorumError } from '@/lib/db/rqlite-client';
import crypto from 'crypto';
import { hashPassword, verifyPassword } from '@/lib/auth/password';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import {
  beginLoginAttempt, settleLoginAttempt, recordLoginAttempt,
  beginDeviceLoginAttempt, settleDeviceLoginAttempt,
  IN_PROGRESS_RETRY_MS, type RateLimitResult,
} from '@/lib/utils/rate-limiter';
import { clientIp, findUserByUsername, startSession } from '@/lib/auth/session';
import { createChallenge, startEmailChallenge } from '@/lib/auth/mfa';
import {
  parseDeviceCookie, findDeviceEntry, verifyDeviceEntry, setKnownDeviceCookie, type DeviceEntry,
} from '@/lib/auth/device-cookie';

let dummyHash: Promise<string> | undefined;

const INVALID ={ error: { message: 'Invalid username or password', code: 'INVALID_CREDENTIALS' } };

function rateLimited(result: RateLimitResult): NextResponse {
  if (result.inProgress) {
    const retryAfterSec = Math.ceil((result.retryAfterMs ?? IN_PROGRESS_RETRY_MS) / 1000);
    return NextResponse.json(
      { error: { message: 'Too many sign-ins at the same moment, try again in a few seconds', code: 'RATE_LIMITED' } },
      { status: 429, headers: { 'Retry-After': String(retryAfterSec) } }
    );
  }
  const retryAfterSec = Math.ceil((result.retryAfterMs ?? 60_000) / 1000);
  return NextResponse.json(
    { error: { message: `Too many attempts, try again in ${Math.ceil(retryAfterSec / 60)} min`, code: 'RATE_LIMITED' } },
    { status: 429, headers: { 'Retry-After': String(retryAfterSec) } }
  );
}

export async function POST(request: NextRequest) {
  let ip = '';
  let username: string | undefined;
  let normalReserved = false;
  let deviceReserved: { userId: string; deviceId: string } | null = null;
  let deviceEntry: DeviceEntry | null = null;
  let knownDevice = false;

  // Settle each reservation exactly once; a path that reaches no verdict releases it.
  const settleNormal = (failed: boolean) => {
    if (!normalReserved) {
      if (failed) recordLoginAttempt(ip, username);
      return;
    }
    normalReserved = false;
    settleLoginAttempt(ip, username, failed);
  };
  const settleDevice = (failed: boolean) => {
    if (!deviceReserved) return;
    const device = deviceReserved;
    deviceReserved = null;
    settleDeviceLoginAttempt(device.userId, device.deviceId, failed);
  };
  const settle = (failed: boolean) => {
    settleNormal(failed);
    settleDevice(failed);
  };

  try {
    const body = await request.json().catch(() => ({}));
    const rawUsername = typeof body?.username === 'string' ? body.username : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    username = rawUsername || undefined;
    ip = clientIp(request);

    // The signed parts need no database. A forged, oversized or expired cookie is simply not known.
    const parsed = parseDeviceCookie(request);
    const candidate = username ? findDeviceEntry(parsed, username) : null;

    const normalLimit = beginLoginAttempt(ip, username);
    if (candidate) {
      const deviceLimit = beginDeviceLoginAttempt(candidate.userId, candidate.deviceId);
      if (deviceLimit.allowed) {
        deviceReserved = { userId: candidate.userId, deviceId: candidate.deviceId };
        deviceEntry = candidate;
        knownDevice = true;
      }
    }

    if (!deviceReserved) {
      // No usable device proof: today's path exactly.
      if (!normalLimit.allowed) return rateLimited(normalLimit);
      normalReserved = true;
    } else if (normalLimit.allowed) {
      // Keep the normal reservation while the proof is checked, so an invalid
      // (for example password-changed) cookie can fall back to today's path.
      normalReserved = true;
    }

    const user = username ? await findUserByUsername(username) : null;

    if (deviceReserved && deviceEntry) {
      if (!user || !verifyDeviceEntry(deviceEntry, user)) {
        // Signed, but not for this account (or its password changed): no device bypass.
        settleDevice(true);
        knownDevice = false;
        if (!normalReserved) return rateLimited(normalLimit);
      }
    }

    if (!user) {
      // Spend the same scrypt time as for a real account (no user enumeration by timing).
      dummyHash ??= hashPassword(crypto.randomUUID());
      await verifyPassword(password || 'x', await dummyHash).catch(() => false);
      settle(true);
      await logAudit({
        action: AuditActions.LOGIN_FAILED,
        details: `Unknown user: ${(username || '').slice(0, 100)}${knownDevice ? ' (known device)' : ''}`,
        status: 'failure', ipAddress: ip,
      });
      return NextResponse.json(INVALID, { status: 401 });
    }
    const valid = password ? await verifyPassword(password, user.password_hash) : false;
    if (!valid) {
      settle(true);
      await logAudit({
        userId: user.id, action: AuditActions.LOGIN_FAILED,
        details: knownDevice ? 'Known device' : undefined,
        status: 'failure', ipAddress: ip,
      });
      return NextResponse.json(INVALID, { status: 401 });
    }
    if (user.disabled) {
      settle(true);
      await logAudit({
        userId: user.id, action: AuditActions.LOGIN_FAILED,
        details: `Account disabled${knownDevice ? ' (known device)' : ''}`,
        status: 'failure', ipAddress: ip,
      });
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

    const response = await startSession(request, user);
    setKnownDeviceCookie(request, response, user);
    return response;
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
