import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  users: new Map<string, Record<string, unknown>>(),
  findError: null as Error | null,
  verifyError: null as Error | null,
  gate: null as Promise<void> | null,
  verifyCalls: 0,
  logAudit: vi.fn(async () => undefined),
}));

vi.mock('@/lib/auth/session', () => ({
  clientIp: (request: NextRequest) => request.headers.get('x-test-ip') || '10.0.0.1',
  findUserByUsername: async (username: string) => {
    if (h.findError) throw h.findError;
    return h.users.get(username) ?? null;
  },
  startSession: async () => new Response(JSON.stringify({ data: { user: { id: 'u1', username: 'alice', role: 'admin' } } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }),
}));

vi.mock('@/lib/auth/password', () => ({
  hashPassword: async () => 'scrypt:aa:bb',
  verifyPassword: async (password: string) => {
    h.verifyCalls += 1;
    if (h.gate) await h.gate;
    if (h.verifyError) throw h.verifyError;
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

let POST: typeof import('./route').POST;

const USER = {
  id: 'u1', username: 'alice', role: 'admin', email: null, display_name: null,
  password_hash: 'hash', disabled: 0, mfa_method: 'none', totp_secret: null,
  totp_enabled: 0, mfa_backup_codes: null, password_changed_at: null,
};

const login = (password: string, ip = '10.0.0.1', username = 'alice') =>
  POST(new NextRequest('https://bosun.test/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-ip': ip },
    body: JSON.stringify({ username, password }),
  }));

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for the login burst');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

function gate(): () => void {
  let release!: () => void;
  h.gate = new Promise<void>(resolve => { release = resolve; });
  return () => release();
}

beforeEach(async () => {
  vi.resetModules();
  h.users = new Map([['alice', { ...USER }]]);
  h.findError = null;
  h.verifyError = null;
  h.gate = null;
  h.verifyCalls = 0;
  h.logAudit.mockClear();
  ({ POST } = await import('./route'));
});

describe('POST /api/auth/login rate limiting', () => {
  it('8 correct logins at once start no lockout, and a correct login right after is allowed', async () => {
    const release = gate();
    const burst = Promise.all(Array.from({ length: 8 }, () => login('right')));
    await waitFor(() => h.verifyCalls === 5);
    release();
    const responses = await burst;
    h.gate = null;

    for (const response of responses) {
      if (response.status === 429) {
        const body = await response.json();
        expect(body.error.message).toMatch(/same moment/i);
        expect(response.headers.get('Retry-After')).toBe('2');
      }
    }

    const after = await login('right');
    expect(after.status).toBe(200);
  });

  it('20 wrong logins at once run at most 5 password checks, then the address is locked for 30 minutes', async () => {
    const release = gate();
    const burst = Promise.all(Array.from({ length: 20 }, () => login('wrong')));
    await waitFor(() => h.verifyCalls === 5);
    release();
    const responses = await burst;
    h.gate = null;

    expect(h.verifyCalls).toBe(5);
    expect(responses.filter(response => response.status === 401)).toHaveLength(5);

    const after = await login('right');
    expect(after.status).toBe(429);
    expect((await after.json()).error.message).toBe('Too many attempts, try again in 30 min');
    expect(after.headers.get('Retry-After')).toBe('1800');
  });

  it('5 wrong logins one after another lock the address', async () => {
    for (let i = 0; i < 5; i++) expect((await login('wrong')).status).toBe(401);

    const after = await login('right');
    expect(after.status).toBe(429);
    expect((await after.json()).error.message).toBe('Too many attempts, try again in 30 min');
  });

  it('4 wrong then 1 correct does not lock, and the 4 failures still count', async () => {
    for (let i = 0; i < 4; i++) expect((await login('wrong')).status).toBe(401);
    expect((await login('right')).status).toBe(200);

    // One more failure reaches the limit: the success did not erase the earlier four.
    expect((await login('wrong')).status).toBe(401);
    const after = await login('right');
    expect(after.status).toBe(429);
    expect((await after.json()).error.message).toBe('Too many attempts, try again in 30 min');
  });

  it('the per-account limit reserves room for attempts in progress across addresses', async () => {
    const release = gate();
    const burst = Promise.all(Array.from({ length: 10 }, (_, i) => login('wrong', `10.1.0.${i}`)));
    await waitFor(() => h.verifyCalls === 10);

    const extra = await login('wrong', '10.2.0.1');
    expect(extra.status).toBe(429);
    expect((await extra.json()).error.message).toMatch(/same moment/i);

    release();
    const responses = await burst;
    h.gate = null;
    expect(responses.every(response => response.status === 401)).toBe(true);

    // The ten failures fill the account budget, so a fresh address is refused too.
    const blocked = await login('right', '10.3.0.1');
    expect(blocked.status).toBe(429);
    expect((await blocked.json()).error.message).toMatch(/^Too many attempts, try again in \d+ min$/);
  });

  it('an internal error during the check leaves no slot taken and counts nothing', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      h.findError = new Error('database is down');
      expect((await login('right')).status).toBe(500);
      h.findError = null;
    } finally {
      errorLog.mockRestore();
    }

    for (let i = 0; i < 5; i++) expect((await login('wrong')).status).toBe(401);
    expect((await login('right')).status).toBe(429);
  });

  it('a no-quorum error during the check leaves no slot taken and counts nothing', async () => {
    h.verifyError = Object.assign(new Error('no quorum'), { code: 'NO_QUORUM' });
    expect((await login('right')).status).toBe(503);
    h.verifyError = null;

    for (let i = 0; i < 5; i++) expect((await login('wrong')).status).toBe(401);
    expect((await login('right')).status).toBe(429);
  });
});
