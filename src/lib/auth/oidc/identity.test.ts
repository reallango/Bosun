import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeDb } from '../../../../test/fake-db';

const state = vi.hoisted(() => ({ db: null as FakeDb | null }));

vi.mock('@/lib/db/rqlite-client', async () => {
  const { FakeDb, rowsToObjects } = await import('../../../../test/fake-db');
  state.db = new FakeDb();
  return { rqlite: state.db, rowsToObjects };
});

import { findIdentity, linkIdentity, mapIdentity } from './identity';

const db = () => state.db!;
const claims = (over: Partial<{ iss: string; sub: string; email: string | null; email_verified: boolean }> = {}) => ({
  iss: 'https://idp.example', sub: 'sub-1', email: 'ana@example.com', email_verified: true, ...over,
});

function addUser(id: string, email: string | null, over: Record<string, unknown> = {}) {
  db().users.push({ id, username: id, role: 'viewer', email, disabled: 0, ...over });
}

beforeEach(() => db().reset());

describe('first-time linking (guide 7.2)', () => {
  it('links by verified email when exactly one local account uses it, case-insensitively', async () => {
    addUser('u1', 'Ana@Example.com');
    const outcome = await mapIdentity(claims());
    expect(outcome).toMatchObject({ kind: 'success', linked: true });
    expect(db().identities).toHaveLength(1);
    expect(db().identities[0]).toMatchObject({ user_id: 'u1', issuer: 'https://idp.example', subject: 'sub-1', email_at_link_time: 'ana@example.com' });
  });

  it('refuses an unverified or missing email', async () => {
    addUser('u1', 'ana@example.com');
    expect(await mapIdentity(claims({ email_verified: false }))).toEqual({ kind: 'email_unverified' });
    expect(await mapIdentity(claims({ email: null }))).toEqual({ kind: 'email_unverified' });
    expect(db().identities).toHaveLength(0);
  });

  it('refuses when two accounts share the email (never guesses)', async () => {
    addUser('u1', 'ana@example.com');
    addUser('u2', 'ANA@example.com');
    expect(await mapIdentity(claims())).toEqual({ kind: 'ambiguous' });
    expect(db().identities).toHaveLength(0);
  });

  it('refuses a person with no local account and reports the email', async () => {
    expect(await mapIdentity(claims({ email: 'nobody@example.com' }))).toEqual({ kind: 'no_account', email: 'nobody@example.com' });
    expect(db().identities).toHaveLength(0);
  });

  it('refuses a disabled account matched by email', async () => {
    addUser('u1', 'ana@example.com', { disabled: 1 });
    expect(await mapIdentity(claims())).toMatchObject({ kind: 'disabled' });
    expect(db().identities).toHaveLength(0);
  });
});

describe('later sign-ins match (issuer, subject) only', () => {
  it('signs in after the user email changed at the provider or in Bosun', async () => {
    addUser('u1', 'ana@example.com');
    await mapIdentity(claims());
    db().users[0].email = 'new-address@example.com';
    const outcome = await mapIdentity(claims({ email: 'changed-at-provider@example.com' }));
    expect(outcome).toMatchObject({ kind: 'success', linked: false });
    expect(db().identities).toHaveLength(1);
  });

  it('does not fall back to email when the linked account was deleted', async () => {
    addUser('u1', 'ana@example.com');
    await mapIdentity(claims());
    db().users = [];
    addUser('u2', 'ana@example.com');
    expect(await mapIdentity(claims())).toEqual({ kind: 'no_account', email: 'ana@example.com' });
  });

  it('refuses a disabled linked account', async () => {
    addUser('u1', 'ana@example.com');
    await mapIdentity(claims());
    db().users[0].disabled = 1;
    expect(await mapIdentity(claims())).toMatchObject({ kind: 'disabled' });
  });

  it('updates last_login_at on every successful sign-in', async () => {
    addUser('u1', 'ana@example.com');
    await mapIdentity(claims());
    const before = db().identities[0].last_login_at;
    db().identities[0].last_login_at = '2000-01-01T00:00:00.000Z';
    await mapIdentity(claims());
    expect(db().identities[0].last_login_at).not.toBe('2000-01-01T00:00:00.000Z');
    expect(before).toBeTruthy();
  });

  it('keeps separate identities per issuer for the same subject', async () => {
    addUser('u1', 'ana@example.com');
    await mapIdentity(claims({ iss: 'https://idp-a.example' }));
    const outcome = await mapIdentity(claims({ iss: 'https://idp-b.example' }));
    expect(outcome).toMatchObject({ kind: 'success', linked: true });
    expect(db().identities.map(i => i.issuer).sort()).toEqual(['https://idp-a.example', 'https://idp-b.example']);
  });
});

describe('concurrent first sign-ins', () => {
  it('accepts the same link for the same user and refuses a link to another user', async () => {
    addUser('u1', 'ana@example.com');
    addUser('u2', 'other@example.com');
    const first = await linkIdentity('u1', 'https://idp.example', 'sub-1', 'ana@example.com');
    expect(await linkIdentity('u1', 'https://idp.example', 'sub-1', 'ana@example.com')).toMatchObject({ id: first.id });
    expect(await findIdentity('https://idp.example', 'sub-1')).toMatchObject({ user_id: 'u1' });
    await expect(linkIdentity('u2', 'https://idp.example', 'sub-1', 'ana@example.com')).rejects.toThrow(/UNIQUE/);
  });
});
