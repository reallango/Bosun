import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  users: new Map<string, Record<string, unknown>>(),
  gate: null as Promise<void> | null,
  verifyCalls: 0,
  logAudit: vi.fn(async (entry?: Record<string, unknown>) => { void entry; return undefined; }),
}));

vi.mock('@/lib/auth/jwt', () => ({
  authSecret: () => new TextEncoder().encode('login-device-test-secret'),
}));

vi.mock('@/lib/auth/session', () => ({
  clientIp: (request: NextRequest) => request.headers.get('x-test-ip') || '10.0.0.1',
  findUserByUsername: async (username: string) => h.users.get(username) ?? null,
  startSession: async () => NextResponse.json({ data: { user: { id: 'u1', username: 'alice', role: 'admin' } } }),
}));

vi.mock('@/lib/auth/password', () => ({
  hashPassword: async () => 'scrypt:dummy:hash',
  verifyPassword: async (password: string) => {
    h.verifyCalls += 1;
    if (h.gate) await h.gate;
    return password === 'right';
  },
}));

vi.mock('@/lib/audit/logger', () => ({
  logAudit: h.logAudit,
  AuditActions: { LOGIN: 'auth.login', LOGIN_FAILED: 'auth.login_failed' },
}));

vi.mock('@/lib/auth/mfa', () => ({
  createChallenge: async () => ({ id: 'ch' }),
  startEmailChallenge: async () => ({ challenge: { id: 'ch' }, sent: true }),
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  isNoQuorumError: (error: unknown) => (error as { code?: string } | null)?.code === 'NO_QUORUM',
}));

const ALICE = {
  id: '11111111-1111-4111-8111-111111111111', username: 'alice', role: 'admin', email: null, display_name: null,
  password_hash: 'scrypt:alice:old', disabled: 0, mfa_method: 'none', totp_secret: null, totp_enabled: 0,
  mfa_backup_codes: null, password_changed_at: null,
};
const BOB = { ...ALICE, id: '22222222-2222-4222-8222-222222222222', username: 'bob', password_hash: 'scrypt:bob:old' };
const MALLORY = { ...ALICE, id: '33333333-3333-4333-8333-333333333333', username: 'mallory', password_hash: 'scrypt:mallory:old' };

let POST: typeof import('./route').POST;
let DEVICE_COOKIE_NAME: string;
let buildDeviceCookieValue: typeof import('@/lib/auth/device-cookie').buildDeviceCookieValue;
let parseDeviceCookieValue: typeof import('@/lib/auth/device-cookie').parseDeviceCookieValue;
let findDeviceEntry: typeof import('@/lib/auth/device-cookie').findDeviceEntry;
let checkDeviceLoginRateLimit: typeof import('@/lib/utils/rate-limiter').checkDeviceLoginRateLimit;

const DAY = 24 * 60 * 60 * 1000;

function deviceCookie(username: string, now = Date.now()): string {
  const user = h.users.get(username) as { id: string; username: string; password_hash: string } | undefined;
  if (!user) throw new Error(`no user ${username}`);
  return `${DEVICE_COOKIE_NAME}=${buildDeviceCookieValue([], user, now)}`;
}

function deviceIdFromCookie(cookieHeader: string, username = 'alice'): string {
  const value = cookieHeader.slice(`${DEVICE_COOKIE_NAME}=`.length);
  const entry = findDeviceEntry(parseDeviceCookieValue(value), username);
  if (!entry) throw new Error('no device entry');
  return entry.deviceId;
}

const login = (password: string, ip = '10.0.0.1', username: string | undefined = 'alice', cookie?: string) =>
  POST(new NextRequest('https://bosun.test/api/auth/login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-test-ip': ip,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({ username, password }),
  }));

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for the login burst');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

async function runHour(withCookie: boolean): Promise<number> {
  vi.useFakeTimers();
  const start = Date.parse('2026-01-01T00:00:00Z');
  vi.setSystemTime(new Date(start));
  vi.resetModules();
  resetState();
  await loadModules();

  const cookie = withCookie ? deviceCookie('alice') : undefined;
  let checks = 0;
  for (let window = 0; window < 4; window++) {
    vi.setSystemTime(new Date(start + window * 15 * 60_000));
    // Fill the account bucket with normal attempts first.
    for (let i = 0; i < 10; i++) {
      const response = await login('wrong', `10.200.${window}.${i}`, 'alice');
      if (response.status === 401) checks++;
    }
    // Then try the stolen device while the account bucket is full.
    if (withCookie) {
      for (let i = 0; i < 5; i++) {
        const response = await login('wrong', `10.201.${window}.${i}`, 'alice', cookie);
        if (response.status === 401) checks++;
      }
    }
  }
  expect(h.verifyCalls).toBe(checks);
  return checks;
}

function resetState() {
  h.users = new Map([
    ['alice', { ...ALICE }],
    ['bob', { ...BOB }],
    ['mallory', { ...MALLORY }],
  ]);
  h.gate = null;
  h.verifyCalls = 0;
  h.logAudit.mockClear();
}

async function loadModules() {
  ({ POST } = await import('./route'));
  const device = await import('@/lib/auth/device-cookie');
  DEVICE_COOKIE_NAME = device.DEVICE_COOKIE_NAME;
  buildDeviceCookieValue = device.buildDeviceCookieValue;
  parseDeviceCookieValue = device.parseDeviceCookieValue;
  findDeviceEntry = device.findDeviceEntry;
  ({ checkDeviceLoginRateLimit } = await import('@/lib/utils/rate-limiter'));
}

beforeEach(async () => {
  vi.useRealTimers();
  vi.resetModules();
  resetState();
  await loadModules();
});

describe('known-device login', () => {
  it('keeps the stranger limits number by number', async () => {
    for (let i = 0; i < 5; i++) expect((await login('wrong', '10.10.0.1', 'bob')).status).toBe(401);
    const locked = await login('right', '10.10.0.1', 'bob');
    expect(locked.status).toBe(429);
    expect((await locked.json()).error.message).toBe('Too many attempts, try again in 30 min');
    expect(locked.headers.get('Retry-After')).toBe('1800');

    for (let i = 0; i < 10; i++) expect((await login('wrong', `10.11.0.${i}`, 'alice')).status).toBe(401);
    const accountLocked = await login('right', '10.12.0.1', 'alice');
    expect(accountLocked.status).toBe(429);
    expect((await accountLocked.json()).error.message).toMatch(/^Too many attempts, try again in \d+ min$/);
  });

  it('lets a known device in with the right password while its address is locked', async () => {
    const ip = '10.20.0.1';
    for (let i = 0; i < 5; i++) expect((await login('wrong', ip, 'nobody')).status).toBe(401);
    expect((await login('right', ip, 'alice')).status).toBe(429);

    const response = await login('right', ip, 'alice', deviceCookie('alice'));
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('bosun_device=');
  });

  it("a stranger flooding the account blocks the owner's known device with the same 429", async () => {
    for (let i = 0; i < 10; i++) expect((await login('wrong', `10.30.0.${i}`, 'alice')).status).toBe(401);
    expect((await login('right', '10.31.0.1', 'alice')).status).toBe(429);

    const response = await login('right', '10.31.0.1', 'alice', deviceCookie('alice'));
    expect(response.status).toBe(429);
    expect((await response.json()).error.message).toMatch(/^Too many attempts, try again in \d+ min$/);
  });

  it('locks the device bucket after five failures and then falls back to the normal path', async () => {
    const cookie = deviceCookie('alice');
    const deviceId = deviceIdFromCookie(cookie);

    for (let i = 0; i < 5; i++) {
      expect((await login('wrong', `10.40.0.${i}`, 'alice', cookie)).status).toBe(401);
    }
    expect(checkDeviceLoginRateLimit(ALICE.id, deviceId).allowed).toBe(false);

    const target = '10.41.0.1';
    for (let i = 0; i < 5; i++) expect((await login('wrong', target, 'nobody')).status).toBe(401);
    // The device bucket is locked, so the cookie no longer bypasses the address lock.
    expect((await login('right', target, 'alice', cookie)).status).toBe(429);
  });

  it('a cookie for alice gives nothing when signing in as bob', async () => {
    const ip = '10.50.0.1';
    for (let i = 0; i < 5; i++) expect((await login('wrong', ip, 'nobody')).status).toBe(401);

    const cookie = deviceCookie('alice');
    expect(findDeviceEntry(parseDeviceCookieValue(cookie.slice(`${DEVICE_COOKIE_NAME}=`.length)), 'bob')).toBeNull();
    expect((await login('right', ip, 'bob', cookie)).status).toBe(429);
  });

  it('treats forged, truncated, oversized and expired cookies as not known', async () => {
    const ip = '10.60.0.1';
    for (let i = 0; i < 5; i++) expect((await login('wrong', ip, 'nobody')).status).toBe(401);
    const callsBefore = h.verifyCalls;

    const good = deviceCookie('alice');
    const [version, payload, mac] = good.slice(`${DEVICE_COOKIE_NAME}=`.length).split('.');
    const bytes = Buffer.from(payload, 'base64url');
    bytes[0] ^= 1;
    const forged = `v1.${bytes.toString('base64url')}.${mac}`;
    const truncated = `${version}.${payload}`;
    const oversized = `v1.${'a'.repeat(5000)}.b`;
    const expired = buildDeviceCookieValue([], h.users.get('alice') as { id: string; username: string; password_hash: string }, Date.now() - 91 * DAY);

    for (const value of [forged, truncated, oversized, expired]) {
      expect((await login('right', ip, 'alice', `${DEVICE_COOKIE_NAME}=${value}`)).status).toBe(429);
    }
    // A locked address does no database lookup or scrypt without a usable cookie.
    expect(h.verifyCalls).toBe(callsBefore);
  });

  it('a password change invalidates an old device cookie', async () => {
    const cookie = deviceCookie('alice');
    h.users.get('alice')!.password_hash = 'scrypt:alice:new';

    const ip = '10.70.0.1';
    for (let i = 0; i < 5; i++) expect((await login('wrong', ip, 'nobody')).status).toBe(401);
    expect((await login('right', ip, 'alice', cookie)).status).toBe(429);

    // The old cookie does not stop a normal sign-in with the new password.
    expect((await login('right', '10.71.0.1', 'alice', cookie)).status).toBe(200);
  });

  it('sets no device cookie before MFA is completed', async () => {
    h.users.get('alice')!.mfa_method = 'totp';
    const response = await login('right', '10.80.0.1', 'alice');
    expect(response.status).toBe(200);
    expect((await response.json()).data.mfa_required).toBe(true);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('runs at most five password checks for a burst with a known device', async () => {
    const cookie = deviceCookie('alice');
    let release!: () => void;
    h.gate = new Promise<void>(resolve => { release = resolve; });
    const burst = Promise.all(Array.from({ length: 8 }, () => login('wrong', '10.90.0.1', 'alice', cookie)));
    await waitFor(() => h.verifyCalls === 5);
    release();
    const responses = await burst;
    h.gate = null;

    expect(h.verifyCalls).toBe(5);
    expect(responses.filter(response => response.status === 401)).toHaveLength(5);
    const refused = responses.filter(response => response.status === 429);
    expect(refused).toHaveLength(3);
    for (const response of refused) {
      expect((await response.json()).error.message).toMatch(/same moment/i);
    }
  });

  it('a parallel burst mixing device and normal paths never exceeds 10 on the account', async () => {
    const cookie = deviceCookie('alice');
    let release!: () => void;
    h.gate = new Promise<void>(resolve => { release = resolve; });
    const attempts = [
      ...Array.from({ length: 8 }, (_, i) => login('wrong', `10.210.0.${i}`, 'alice', cookie)),
      ...Array.from({ length: 8 }, (_, i) => login('wrong', `10.211.0.${i}`, 'alice')),
    ];
    const burst = Promise.all(attempts);
    await waitFor(() => h.verifyCalls === 10);
    release();
    const responses = await burst;
    h.gate = null;

    expect(h.verifyCalls).toBe(10);
    expect(responses.filter(response => response.status === 401)).toHaveLength(10);
    const refused = responses.filter(response => response.status === 429);
    expect(refused).toHaveLength(6);
    for (const response of refused) {
      expect((await response.json()).error.message).toMatch(/same moment/i);
    }
  });

  it('caps a stolen cookie at 40 checks per hour with unlimited addresses, the same as without one', async () => {
    const withCookie = await runHour(true);
    const withoutCookie = await runHour(false);
    vi.useRealTimers();
    expect(withCookie).toBe(40);
    expect(withoutCookie).toBe(40);
  });

  it('does not renew an address lockout from device failures recorded while it is locked', async () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-02-01T00:00:00Z');
    vi.setSystemTime(new Date(start));
    vi.resetModules();
    resetState();
    await loadModules();

    const ip = '10.220.0.1';
    for (let i = 0; i < 5; i++) expect((await login('wrong', ip, 'nobody')).status).toBe(401);
    expect((await login('right', ip, 'alice')).status).toBe(429);

    const cookie = deviceCookie('alice');
    vi.setSystemTime(new Date(start + 25 * 60_000));
    for (let i = 0; i < 5; i++) expect((await login('wrong', ip, 'alice', cookie)).status).toBe(401);

    // The original 30-minute lockout must expire; the device failures at minute
    // 25 were not added to the address bucket, so they cannot renew it.
    vi.setSystemTime(new Date(start + 30 * 60_000));
    expect((await login('wrong', ip, 'bob')).status).toBe(401);

    vi.useRealTimers();
  });

  it('a signed-in attacker gets no extra attempts on another account', async () => {
    const malloryCookie = deviceCookie('mallory');
    const ip = '10.100.0.1';
    for (let i = 0; i < 5; i++) expect((await login('wrong', ip, 'nobody')).status).toBe(401);

    expect(findDeviceEntry(parseDeviceCookieValue(malloryCookie.slice(`${DEVICE_COOKIE_NAME}=`.length)), 'alice')).toBeNull();
    expect((await login('right', ip, 'alice', malloryCookie)).status).toBe(429);

    // On fresh addresses only the normal account limit applies; the cookie adds no bucket for alice.
    for (let i = 0; i < 10; i++) {
      expect((await login('wrong', `10.101.0.${i}`, 'alice', malloryCookie)).status).toBe(401);
    }
    expect((await login('right', '10.102.0.1', 'alice', malloryCookie)).status).toBe(429);
  });

  it('audits that a known device was used for a failed password', async () => {
    const response = await login('wrong', '10.110.0.1', 'alice', deviceCookie('alice'));
    expect(response.status).toBe(401);
    const call = h.logAudit.mock.calls.find(args => (args[0] as { action?: string }).action === 'auth.login_failed');
    expect((call?.[0] as { details?: string } | undefined)?.details).toBe('Known device');
  });
});
