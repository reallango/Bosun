import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { FakeDb } from '../../../../../test/fake-db';

const state = vi.hoisted(() => ({ db: null as FakeDb | null, only: false }));

vi.mock('@/lib/db/rqlite-client', async () => {
  const { FakeDb, rowsToObjects } = await import('../../../../../test/fake-db');
  state.db = new FakeDb();
  return { rqlite: state.db, rowsToObjects };
});
vi.mock('@/lib/auth/middleware', () => ({
  requireUserOrFullKey: async () => ({ userId: 'actor', username: 'actor', role: 'admin' }),
  clientIp: () => '10.3.0.1',
}));
vi.mock('@/lib/auth/oidc/settings', () => ({
  oidcOnlyEnabled: async () => state.only,
  hasUsablePassword: (hash: string) => /^scrypt:[0-9a-f]+:[0-9a-f]+$/i.test(hash),
}));
vi.mock('@/lib/audit/logger', async () => {
  const actual = await vi.importActual<typeof import('@/lib/audit/logger')>('@/lib/audit/logger');
  return { ...actual, logAudit: async () => undefined };
});

import { DELETE, PATCH } from './route';

const db = () => state.db!;
const params = (userId: string) => ({ params: Promise.resolve({ userId }) });
const request = (method: string, body?: unknown) => new NextRequest('http://bosun.test/api/users/u1', {
  method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
});

function user(id: string, role = 'admin', disabled = 0, passwordHash = 'scrypt:aa:bb') {
  db().users.push({ id, username: id, role, email: `${id}@example.com`, disabled, password_hash: passwordHash });
}

beforeEach(() => {
  db().reset();
  state.only = false;
});

describe('deleting a user', () => {
  it('deletes their OIDC identities with them', async () => {
    user('u1', 'operator');
    db().identities.push({
      id: 'i1', user_id: 'u1', issuer: 'https://idp.example', subject: 'sub-1',
      email_at_link_time: 'ana@example.com', created_at: '2026-01-01', last_login_at: null,
    });
    const response = await DELETE(request('DELETE'), params('u1'));
    expect(response.status).toBe(200);
    expect(db().identities).toHaveLength(0);
    expect(db().users).toHaveLength(0);
    expect(db().statements.some(s => /DELETE FROM oidc_identities WHERE user_id/.test(s.sql))).toBe(true);
  });
});

describe('while OIDC-only mode is on', () => {
  it('refuses to delete, disable or demote the last enabled local admin with a password', async () => {
    state.only = true;
    user('u1', 'admin');
    // Another enabled admin exists (so the ordinary last-admin rule passes) but has no usable password.
    user('u2', 'admin', 0, '!unusable');
    expect((await DELETE(request('DELETE'), params('u1'))).status).toBe(409);
    expect((await PATCH(request('PATCH', { disabled: true }), params('u1'))).status).toBe(409);
    expect((await PATCH(request('PATCH', { role: 'operator' }), params('u1'))).status).toBe(409);
    expect(db().users.some(u => u.id === 'u1')).toBe(true);
  });

  it('allows it when another local admin with a password remains', async () => {
    state.only = true;
    user('u1', 'admin');
    user('u2', 'admin');
    expect((await DELETE(request('DELETE'), params('u1'))).status).toBe(200);
  });

  it('does not block anything when OIDC-only is off', async () => {
    user('u1', 'admin');
    user('u2', 'admin', 0, '!unusable');
    expect((await PATCH(request('PATCH', { disabled: true }), params('u1'))).status).toBe(200);
  });
});
