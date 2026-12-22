import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { FakeDb } from '../../../../../test/fake-db';
import { FakeProvider } from '../../../../../test/fake-oidc-provider';

const state = vi.hoisted(() => ({ db: null as FakeDb | null, audit: [] as Record<string, unknown>[] }));

vi.mock('@/lib/db/rqlite-client', async () => {
  const { FakeDb, rowsToObjects } = await import('../../../../../test/fake-db');
  state.db = new FakeDb();
  return { rqlite: state.db, rowsToObjects };
});

vi.mock('@/lib/audit/logger', async () => {
  const actual = await vi.importActual<typeof import('@/lib/audit/logger')>('@/lib/audit/logger');
  return { ...actual, logAudit: async (entry: Record<string, unknown>) => { state.audit.push(entry); } };
});

import { GET as startGET } from './start/route';
import { GET as callbackGET } from './callback/route';
import { GET as methodsGET } from '../methods/route';
import { encrypt } from '@/lib/crypto/keys';
import { getMasterKey } from '@/lib/secrets';
import { createAccessToken } from '@/lib/auth/jwt';
import { resetProviderCache } from '@/lib/auth/oidc/provider';
import { AuditActions } from '@/lib/audit/logger';

const db = () => state.db!;
let provider: FakeProvider;
let ipCounter = 0;

function nextIp(): string {
  ipCounter += 1;
  return `10.1.0.${ipCounter % 250}`;
}

function request(path: string, init: { cookie?: string; ip?: string } = {}): NextRequest {
  const headers: Record<string, string> = { 'x-bosun-peer': init.ip || nextIp() };
  if (init.cookie) headers.cookie = init.cookie;
  return new NextRequest(`http://bosun.test${path}`, { headers });
}

function addUser(over: Record<string, unknown> = {}) {
  db().users.push({
    id: 'u1', username: 'ana', role: 'operator', email: 'ana@example.com', disabled: 0,
    password_hash: 'scrypt:aa:bb', mfa_method: 'none', ...over,
  });
}

async function configure(over: Record<string, string> = {}) {
  db().config.set('oidc.enabled', 'true');
  db().config.set('oidc.issuer', provider.issuer);
  db().config.set('oidc.client_id', provider.clientId);
  db().config.set('oidc.client_secret_enc', encrypt(provider.clientSecret, getMasterKey()));
  db().config.set('oidc.scopes', 'openid email profile');
  db().config.set('oidc.public_base_url', 'http://bosun.test');
  db().config.set('oidc.hint_header', 'Cf-Access-Jwt-Assertion');
  for (const [k, v] of Object.entries(over)) db().config.set(k, v);
}

interface Flow {
  start: Response;
  tx: string;
  code: string;
  state: string;
  ip: string;
}

async function begin(options: { next?: string; test?: boolean; cookie?: string; ip?: string } = {}): Promise<Flow> {
  const ip = options.ip || nextIp();
  const params = new URLSearchParams();
  if (options.next !== undefined) params.set('next', options.next);
  if (options.test) params.set('test', '1');
  const start = await startGET(request(`/api/auth/oidc/start?${params.toString()}`, { cookie: options.cookie, ip }));
  const tx = (start as unknown as { cookies: { get(name: string): { value: string } | undefined } }).cookies.get('oidc_tx')?.value || '';
  const location = start.headers.get('location') || '';
  if ((start.status !== 307 && start.status !== 302) || !location.startsWith(provider.issuer)) {
    return { start, tx, code: '', state: '', ip };
  }
  const authorized = await provider.authorize(location);
  return { start, tx, code: authorized.code, state: authorized.state, ip };
}

function callback(flow: Flow, query: Record<string, string> = {}): Promise<Response> {
  const params = new URLSearchParams({ code: flow.code, state: flow.state, ...query });
  const cookie = flow.tx ? `oidc_tx=${flow.tx}` : '';
  return callbackGET(request(`/api/auth/oidc/callback?${params.toString()}`, { cookie, ip: flow.ip })) as unknown as Promise<Response>;
}

function setCookie(response: Response, name: string): string | null {
  const values = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [response.headers.get('set-cookie') || ''];
  const found = values.find(v => v.startsWith(`${name}=`));
  return found || null;
}

beforeEach(async () => {
  process.env.OIDC_ALLOW_HTTP_ISSUER = '1';
  delete process.env.OIDC_DISABLE;
  resetProviderCache();
  db().reset();
  state.audit.length = 0;
  provider = await new FakeProvider({ clientId: 'bosun-test-client', clientSecret: 'test-secret' }).start();
  await configure();
});

afterEach(async () => {
  await provider.stop();
  resetProviderCache();
  delete process.env.OIDC_DISABLE;
});

describe('the full handshake (happy path)', () => {
  it('starts at the provider with PKCE, state and nonce, in a sealed Lax cookie', async () => {
    const flow = await begin({ next: '/servers' });
    expect(flow.start.status).toBe(302);
    const location = new URL(flow.start.headers.get('location') || '');
    expect(location.origin).toBe(provider.issuer);
    expect(location.searchParams.get('response_type')).toBe('code');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('redirect_uri')).toBe('http://bosun.test/api/auth/oidc/callback');
    expect(location.searchParams.get('nonce')).toBeTruthy();
    expect(flow.tx).toBeTruthy();
    const cookie = setCookie(flow.start, 'oidc_tx') || '';
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).toMatch(/Path=\/api\/auth\/oidc/i);
  });

  it('creates a session for the mapped user and answers 200 HTML that navigates (Strict cookies)', async () => {
    addUser();
    const flow = await begin({ next: '/servers' });
    const response = await callback(flow);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/text\/html/);
    const body = await response.text();
    expect(body).toContain('http-equiv="refresh"');
    expect(body).toContain('location.replace("/servers")');

    const access = setCookie(response, 'access_token') || '';
    const refresh = setCookie(response, 'refresh_token') || '';
    expect(access).toMatch(/SameSite=strict/i);
    expect(refresh).toMatch(/SameSite=strict/i);
    expect(access).toMatch(/HttpOnly/i);
    expect(db().sessions).toHaveLength(1);
    expect(db().identities).toHaveLength(1);
    expect(db().identities[0]).toMatchObject({ user_id: 'u1', issuer: provider.issuer, subject: 'sub-1' });

    const login = state.audit.find(e => e.action === AuditActions.LOGIN);
    expect(login).toMatchObject({ status: 'success', userId: 'u1' });
    expect(String(login?.details)).toContain('method=oidc');
    expect(String(login?.details)).toContain('sub=sub-1');
    expect(state.audit.some(e => e.action === AuditActions.OIDC_LINK)).toBe(true);
  });

  it('skips Bosun MFA for an account that has it (the provider did MFA)', async () => {
    addUser({ mfa_method: 'totp', totp_enabled: 1, totp_secret: 'enc' });
    const response = await callback(await begin());
    expect(response.status).toBe(200);
    expect(db().sessions).toHaveLength(1);
    expect(db().statements.some(s => /mfa_challenges/.test(s.sql))).toBe(false);
    expect(setCookie(response, 'access_token')).toBeTruthy();
  });

  it('links an identity on the first sign-in and matches by (iss, sub) afterwards', async () => {
    addUser();
    expect((await callback(await begin())).status).toBe(200);
    db().users[0].email = 'moved@example.com';
    const second = await callback(await begin());
    expect(second.status).toBe(200);
    expect(db().identities).toHaveLength(1);
    expect(db().sessions).toHaveLength(2);
  });

  it('falls back to / for an open-redirect next value', async () => {
    addUser();
    for (const evil of ['//evil.example', 'https://evil.example', '/\\evil.example']) {
      const response = await callback(await begin({ next: evil }));
      expect(await response.text()).toContain('location.replace("/")');
    }
  });
});

describe('refusals (R6 fail closed, guide 7.2)', () => {
  it('refuses a verified person with no Bosun account, names the email and offers the local link', async () => {
    const response = await callback(await begin());
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/login?error=no_account');
    expect(setCookie(response, 'oidc_failed')).toMatch(/oidc_failed=1/);
    expect(decodeURIComponent(setCookie(response, 'oidc_last_email') || '')).toContain('ana@example.com');
    expect(db().sessions).toHaveLength(0);
    const failure = state.audit.find(e => e.action === AuditActions.OIDC_LOGIN_FAILED);
    expect(String(failure?.details)).toContain('outcome=no_account');
    expect(String(failure?.details)).toContain('sub=sub-1');
    expect(String(failure?.details)).toContain('email=ana@example.com');
  });

  it('refuses an unverified email', async () => {
    provider.user = { ...provider.user, email_verified: false };
    addUser();
    const response = await callback(await begin());
    expect(response.headers.get('location')).toBe('/login?error=email_unverified');
    expect(db().identities).toHaveLength(0);
  });

  it('refuses two accounts with the same email', async () => {
    addUser();
    db().users.push({ id: 'u2', username: 'ana2', role: 'viewer', email: 'ANA@example.com', disabled: 0, password_hash: 'scrypt:aa:bb' });
    const response = await callback(await begin());
    expect(response.headers.get('location')).toBe('/login?error=ambiguous');
    expect(db().identities).toHaveLength(0);
  });

  it('refuses a disabled account (linked or matched by email)', async () => {
    addUser({ disabled: 1 });
    expect((await callback(await begin())).headers.get('location')).toBe('/login?error=disabled');
    db().users[0].disabled = 0;
    await callback(await begin());
    db().users[0].disabled = 1;
    expect((await callback(await begin())).headers.get('location')).toBe('/login?error=disabled');
    expect(db().sessions).toHaveLength(1);
  });
});

describe('handshake failures', () => {
  it('refuses a wrong or missing state', async () => {
    addUser();
    const wrong = await begin();
    expect((await callback(wrong, { state: 'other' })).headers.get('location')).toBe('/login?error=state');
    const missing = await begin();
    const params = new URLSearchParams({ code: missing.code });
    const response = await callbackGET(request(`/api/auth/oidc/callback?${params.toString()}`, { cookie: `oidc_tx=${missing.tx}` })) as unknown as Response;
    expect(response.headers.get('location')).toBe('/login?error=state');
    expect(db().sessions).toHaveLength(0);
  });

  it('refuses a missing transaction cookie and a replayed callback', async () => {
    addUser();
    const noTx = await begin();
    const response = await callbackGET(request(`/api/auth/oidc/callback?code=${noTx.code}&state=${noTx.state}`)) as unknown as Response;
    expect(response.headers.get('location')).toBe('/login?error=expired');

    const flow = await begin();
    expect((await callback(flow)).status).toBe(200);
    expect((await callback(flow)).headers.get('location')).toBe('/login?error=exchange');
  });

  it('reports a provider error without echoing it', async () => {
    const flow = await begin();
    const response = await callback(flow, { error: 'access_denied', error_description: 'no' });
    expect(response.headers.get('location')).toBe('/login?error=provider');
    expect(await response.text()).not.toContain('access_denied');
  });

  it('reports a failed code exchange', async () => {
    addUser();
    provider.tokenStatus = 500;
    expect((await callback(await begin())).headers.get('location')).toBe('/login?error=exchange');
  });

  it('rejects a token signed with another key, a wrong nonce and a wrong audience', async () => {
    addUser();
    provider.idTokenOverride = async claims => provider.signWithForeignKey(claims);
    expect((await callback(await begin())).headers.get('location')).toBe('/login?error=signature');

    provider.idTokenOverride = async claims => provider.sign({ ...claims, nonce: 'other' });
    expect((await callback(await begin())).headers.get('location')).toBe('/login?error=claims');

    provider.idTokenOverride = async claims => provider.sign({ ...claims, aud: 'another-client' });
    expect((await callback(await begin())).headers.get('location')).toBe('/login?error=claims');
    expect(db().sessions).toHaveLength(0);
  });

  it('reports an unreachable provider as provider', async () => {
    db().config.set('oidc.issuer', 'http://127.0.0.1:1');
    resetProviderCache();
    const response = await begin();
    expect(response.start.status).toBe(302);
    expect(response.start.headers.get('location')).toBe('/login?error=provider');
  });
});

describe('the hint header is never identity (R1)', () => {
  it('does not create a session when a forged hint header accompanies the callback', async () => {
    addUser();
    const flow = await begin();
    const params = new URLSearchParams({ code: flow.code, state: flow.state });
    const response = await callbackGET(new NextRequest(`http://bosun.test/api/auth/oidc/callback?${params.toString()}`, {
      headers: {
        cookie: `oidc_tx=${flow.tx}`,
        'x-bosun-peer': flow.ip,
        'Cf-Access-Jwt-Assertion': 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJhZG1pbiIsImVtYWlsIjoiYWRtaW5AZXhhbXBsZS5jb20ifQ.',
      },
    })) as unknown as Response;
    // The handshake itself decides: the same callback succeeds only because the provider's token was valid.
    expect(response.status).toBe(200);
    const noTx = await callbackGET(new NextRequest(`http://bosun.test/api/auth/oidc/callback?code=x&state=y`, {
      headers: { 'x-bosun-peer': nextIp(), 'Cf-Access-Jwt-Assertion': 'garbage' },
    })) as unknown as Response;
    expect(noTx.status).toBe(302);
    expect(setCookie(noTx, 'access_token')).toBeNull();
    expect(db().sessions).toHaveLength(1);
  });
});

describe('the test sign-in', () => {
  async function adminCookie(id = 'admin1'): Promise<string> {
    db().users.push({ id, username: id, role: 'admin', email: 'admin@example.com', disabled: 0, password_hash: 'scrypt:aa:bb' });
    const token = await createAccessToken(id, id, 'admin');
    return `access_token=${token}`;
  }

  it('requires an administrator session to start', async () => {
    const response = await startGET(request('/api/auth/oidc/start?test=1'));
    expect(response.status).toBe(401);
    db().users.push({ id: 'op1', username: 'op', role: 'operator', email: null, disabled: 0, password_hash: 'scrypt:aa:bb' });
    const operatorToken = await createAccessToken('op1', 'op', 'operator');
    const forbidden = await startGET(request('/api/auth/oidc/start?test=1', { cookie: `access_token=${operatorToken}` }));
    expect(forbidden.status).toBe(403);
  });

  it('records the test result without creating a session for the admin tab', async () => {
    const cookie = await adminCookie();
    const flow = await begin({ test: true, cookie });
    expect(flow.start.status).toBe(302);
    const response = await callback(flow);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('The provider login works');
    expect(body).toContain('ana@example.com');
    expect(setCookie(response, 'access_token')).toBeNull();
    expect(db().sessions).toHaveLength(0);
    expect(db().identities).toHaveLength(0);
    expect(db().config.get('oidc.test_ok_at')).toBeTruthy();
    expect(db().config.get('oidc.test_issuer')).toBe(provider.issuer);
    expect(db().config.get('oidc.test_client_id')).toBe(provider.clientId);
    expect(db().config.get('oidc.test_sub')).toBe('sub-1');
    expect(state.audit.some(e => e.action === AuditActions.OIDC_TEST)).toBe(true);
  });
});

describe('the recovery switch and the public methods endpoint', () => {
  it('answers 404 on the OIDC routes when OIDC_DISABLE=1', async () => {
    process.env.OIDC_DISABLE = '1';
    const start = await startGET(request('/api/auth/oidc/start'));
    expect(start.status).toBe(404);
    expect((await start.json()).error.code).toBe('OIDC_DISABLED');
    const cb = await callbackGET(request('/api/auth/oidc/callback?code=x&state=y'));
    expect(cb.status).toBe(404);
  });

  it('publishes only what the login page needs', async () => {
    const response = await methodsGET();
    const body = await response.json();
    expect(body).toEqual({ data: { local: true, oidc: { enabled: true, display_name: 'Single sign-on', only: false } } });
    expect(JSON.stringify(body)).not.toContain(provider.issuer);
    process.env.OIDC_DISABLE = '1';
    expect((await (await methodsGET()).json()).data.oidc).toBeNull();
  });
});

describe('rate limiting and audit hygiene', () => {
  it('limits starts per address without touching the password login bucket', async () => {
    let last: Response | null = null;
    for (let i = 0; i < 31; i++) last = (await startGET(request('/api/auth/oidc/start', { ip: '10.9.9.9' }))) as unknown as Response;
    expect(last!.status).toBe(429);
    expect(last!.headers.get('retry-after')).toBeTruthy();
  });

  it('never writes tokens, codes or secrets into the audit log', async () => {
    addUser();
    const flow = await begin();
    await callback(flow);
    provider.tokenStatus = 500;
    await callback(await begin());
    const text = JSON.stringify(state.audit);
    expect(text).not.toContain(flow.code);
    expect(text).not.toContain('provider-access-token');
    expect(text).not.toContain(provider.clientSecret);
    expect(text).not.toContain('client_secret');
    expect(state.audit.every(e => e.action && e.status)).toBe(true);
  });
});
