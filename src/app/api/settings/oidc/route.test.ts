import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { FakeDb } from '../../../../../test/fake-db';

const state = vi.hoisted(() => ({ db: null as FakeDb | null }));

vi.mock('@/lib/db/rqlite-client', async () => {
  const { FakeDb, rowsToObjects } = await import('../../../../../test/fake-db');
  state.db = new FakeDb();
  return { rqlite: state.db, rowsToObjects };
});

import { GET, PUT } from './route';
import { createAccessToken } from '@/lib/auth/jwt';

const db = () => state.db!;

async function token(role: 'admin' | 'operator' | 'viewer', id = `${role}-1`): Promise<string> {
  if (!db().users.some(u => u.id === id)) {
    db().users.push({ id, username: id, role, email: `${id}@example.com`, disabled: 0, password_hash: 'scrypt:aa:bb' });
  }
  return createAccessToken(id, id, role);
}

function request(method: 'GET' | 'PUT', body?: Record<string, unknown>, cookie?: string): NextRequest {
  const headers: Record<string, string> = { 'x-bosun-peer': '10.2.0.1' };
  if (cookie) headers.cookie = `access_token=${cookie}`;
  if (body) headers['content-type'] = 'application/json';
  return new NextRequest('http://bosun.test/api/settings/oidc', {
    method, headers, ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const put = (body: Record<string, unknown>, cookie: string) => PUT(request('PUT', body, cookie));
const get = (cookie: string) => GET(request('GET', undefined, cookie));

const valid = {
  issuer: 'https://team.cloudflareaccess.com',
  client_id: 'client-1',
  public_base_url: 'https://bosun.example.com',
};

beforeEach(() => {
  db().reset();
  delete process.env.OIDC_DISABLE;
  delete process.env.OIDC_ALLOW_HTTP_ISSUER;
  delete process.env.APP_URL;
  db().users.push({ id: 'admin-1', username: 'admin', role: 'admin', email: 'admin@example.com', disabled: 0, password_hash: 'scrypt:aa:bb' });
});

describe('access control', () => {
  it('is admin only', async () => {
    expect((await GET(request('GET'))).status).toBe(401);
    expect((await get(await token('operator'))).status).toBe(403);
    expect((await put({ enabled: false }, await token('viewer'))).status).toBe(403);
    expect((await get(await token('admin'))).status).toBe(200);
  });
});

describe('reading and secrets', () => {
  it('never returns the client secret, only whether one is set', async () => {
    const admin = await token('admin');
    const saved = await put({ ...valid, client_secret: 'super-secret-value' }, admin);
    expect(saved.status).toBe(200);
    const text = await saved.text();
    expect(text).not.toContain('super-secret-value');
    expect(JSON.parse(text).data.client_secret_set).toBe(true);
    expect(db().config.get('oidc.client_secret_enc')).toBeTruthy();
    expect(db().config.get('oidc.client_secret_enc')).not.toContain('super-secret-value');
    expect(JSON.stringify(db().statements)).not.toContain('super-secret-value');
  });

  it('keeps the saved secret when the field is blank, and clears it on request', async () => {
    const admin = await token('admin');
    await put({ ...valid, client_secret: 'one' }, admin);
    const enc = db().config.get('oidc.client_secret_enc');
    await put({ ...valid, client_secret: '' }, admin);
    expect(db().config.get('oidc.client_secret_enc')).toBe(enc);
    await put({ ...valid, clear_client_secret: true }, admin);
    expect(db().config.get('oidc.client_secret_enc')).toBe('');
  });

  it('shows the exact redirect URI and the effective base URL', async () => {
    const admin = await token('admin');
    const body = await (await put(valid, admin)).json();
    expect(body.data.redirect_uri).toBe('https://bosun.example.com/api/auth/oidc/callback');
    expect(body.data.public_base_url_effective).toBe('https://bosun.example.com');
  });

  it('derives the base URL from app.url when the field is empty', async () => {
    const admin = await token('admin');
    db().config.set('app.url', 'https://from-app-url.example.com');
    const body = await (await put({ ...valid, public_base_url: '' }, admin)).json();
    expect(body.data.redirect_uri).toBe('https://from-app-url.example.com/api/auth/oidc/callback');
  });

  it('reports the recovery switch', async () => {
    process.env.OIDC_DISABLE = '1';
    const body = await (await get(await token('admin'))).json();
    expect(body.data.oidc_disable_env).toBe(true);
  });
});

describe('validation', () => {
  it('requires https issuers, except localhost and the test flag', async () => {
    const admin = await token('admin');
    expect((await put({ ...valid, issuer: 'http://idp.example.com' }, admin)).status).toBe(400);
    expect((await put({ ...valid, issuer: 'not a url' }, admin)).status).toBe(400);
    expect((await put({ ...valid, issuer: 'https://idp.example.com/?x=1' }, admin)).status).toBe(400);
    expect((await put({ ...valid, issuer: 'http://localhost:9000' }, admin)).status).toBe(200);
    process.env.OIDC_ALLOW_HTTP_ISSUER = '1';
    expect((await put({ ...valid, issuer: 'http://idp.example.com' }, admin)).status).toBe(200);
  });

  it('requires an issuer, a client id and a base URL to enable', async () => {
    const admin = await token('admin');
    const noIssuer = await put({ enabled: true, client_id: 'c', public_base_url: 'https://b.example.com' }, admin);
    expect(noIssuer.status).toBe(400);
    const noClient = await put({ enabled: true, issuer: valid.issuer, public_base_url: 'https://b.example.com' }, admin);
    expect(noClient.status).toBe(400);
    const noBase = await put({ enabled: true, issuer: valid.issuer, client_id: 'c' }, admin);
    expect(noBase.status).toBe(400);
  });

  it('validates scopes, the hint header and the button text', async () => {
    const admin = await token('admin');
    expect((await put({ ...valid, scopes: 'email profile' }, admin)).status).toBe(400);
    expect((await put({ ...valid, hint_header: 'bad header' }, admin)).status).toBe(400);
    expect((await put({ ...valid, display_name: 'x'.repeat(101) }, admin)).status).toBe(400);
    const body = await (await put({ ...valid, hint_header: '' }, admin)).json();
    expect(body.data.hint_header).toBe('');
    expect(body.data.scopes).toBe('openid email profile');
    expect(body.data.display_name).toBe('Single sign-on');
  });
});

describe('OIDC-only gating', () => {
  async function enableAndTest(admin: string) {
    await put({ ...valid, enabled: true, client_secret: 's' }, admin);
    db().config.set('oidc.test_ok_at', new Date().toISOString());
    db().config.set('oidc.test_issuer', valid.issuer);
    db().config.set('oidc.test_client_id', valid.client_id);
  }

  it('refuses OIDC-only without a successful test for the current issuer and client id', async () => {
    const admin = await token('admin');
    await put({ ...valid, enabled: true }, admin);
    const response = await put({ only: true }, admin);
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toMatch(/test sign-in/i);
  });

  it('refuses OIDC-only without an enabled local admin with a password', async () => {
    const admin = await token('admin');
    await enableAndTest(admin);
    db().users = [{ id: 'x', username: 'x', role: 'admin', email: null, disabled: 0, password_hash: '!unusable' }];
    const xToken = await createAccessToken('x', 'x', 'admin');
    const response = await put({ only: true }, xToken);
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toMatch(/local administrator with a password/i);
  });

  it('enables OIDC-only after a test and with a local admin, and refuses it while disabled', async () => {
    const admin = await token('admin');
    await enableAndTest(admin);
    expect((await put({ only: true }, admin)).status).toBe(200);
    expect(db().config.get('oidc.only')).toBe('true');
    await put({ enabled: false }, admin);
    expect(db().config.get('oidc.only')).toBe('false');
  });

  it('clears the test result and turns OIDC-only off when the issuer or client id changes', async () => {
    const admin = await token('admin');
    await enableAndTest(admin);
    await put({ only: true }, admin);
    const body = await (await put({ ...valid, issuer: 'https://new-idp.example.com' }, admin)).json();
    expect(db().config.get('oidc.test_ok_at')).toBe('');
    expect(body.data.test_matches_current).toBe(false);
    expect(body.data.only).toBe(false);
  });
});
