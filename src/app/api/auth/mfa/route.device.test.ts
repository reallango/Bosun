import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  result: { ok: true, via: 'totp', totpStep: 1 } as { ok: boolean; via?: string; totpStep?: number },
}));

vi.mock('@/lib/auth/jwt', () => ({
  authSecret: () => new TextEncoder().encode('mfa-device-test-secret'),
}));

const USER = {
  id: '11111111-1111-4111-8111-111111111111', username: 'alice', role: 'admin', email: null, display_name: null,
  password_hash: 'scrypt:alice:old', disabled: 0, mfa_method: 'totp', totp_secret: null, totp_enabled: 1,
  mfa_backup_codes: null, password_changed_at: null,
};

vi.mock('@/lib/auth/session', () => ({
  clientIp: () => '10.0.0.1',
  findUserById: async () => ({ ...USER }),
  startSession: async () => NextResponse.json({ data: { user: { id: USER.id, username: USER.username, role: USER.role } } }),
}));

vi.mock('@/lib/auth/mfa', () => ({
  getChallenge: async () => ({ id: 'ch', user_id: USER.id, method: 'totp', code_hash: null, attempts: 0, expires_at: '', used_at: null }),
  challengeUsable: () => true,
  registerAttempt: async () => true,
  markChallengeUsed: async () => true,
  verifySecondFactor: async () => h.result,
  mfaLimiter: { check: () => ({ allowed: true }), record: () => undefined },
  MAX_CHALLENGE_ATTEMPTS: 5,
}));

vi.mock('@/lib/audit/logger', () => ({
  logAudit: vi.fn(async () => undefined),
  AuditActions: { LOGIN_FAILED: 'auth.login_failed' },
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  isNoQuorumError: () => false,
}));

import { POST } from './route';

const post = () => POST(new NextRequest('https://bosun.test/api/auth/mfa', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ challenge_id: 'ch', code: '123456' }),
}));

beforeEach(() => {
  h.result = { ok: true, via: 'totp', totpStep: 1 };
});

describe('POST /api/auth/mfa known-device cookie', () => {
  it('sets the device cookie only after the second factor succeeds', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('bosun_device=');
  });

  it('sets no device cookie when the code is wrong', async () => {
    h.result = { ok: false };
    const response = await post();
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});
