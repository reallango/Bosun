import { describe, it, expect } from 'vitest';
import { DEFAULT_DETACHED_TTL_MS, MAX_DETACHED_TTL_MS, MIN_DETACHED_TTL_MS, detachedTtlMs, sameSessionTarget, sessionKeyFor, sessionOwnedBy } from './session-binding';

const session = {
  ownerUserId: 'user-1',
  serverId: 'srv-1',
  cmdLabel: 'Shell: web',
  username: 'alice',
};

describe('sessionKeyFor', () => {
  it('keeps one shell id apart for two people, and together for one person', () => {
    const id = 'docker-shell:srv-1:web';
    expect(sessionKeyFor('user-1', id)).not.toBe(sessionKeyFor('user-2', id));
    expect(sessionKeyFor('user-1', id)).toBe(sessionKeyFor('user-1', id));
  });
});

describe('sessionOwnedBy', () => {
  it('lets only the user who opened the session attach to it', () => {
    expect(sessionOwnedBy(session, 'user-1')).toBe(true);
    expect(sessionOwnedBy(session, 'user-2')).toBe(false);
    expect(sessionOwnedBy(session, undefined)).toBe(false);
    expect(sessionOwnedBy(undefined, 'user-1')).toBe(false);
  });

  it('refuses a session that has no owner at all', () => {
    expect(sessionOwnedBy({ ...session, ownerUserId: null }, null)).toBe(false);
  });
});

describe('sameSessionTarget', () => {
  const target = { serverId: 'srv-1', cmdLabel: 'Shell: web', username: 'alice' };

  it('reattaches only to the same server, command and SSH account', () => {
    expect(sameSessionTarget(session, target)).toBe(true);
    expect(sameSessionTarget(session, { ...target, serverId: 'srv-2' })).toBe(false);
    expect(sameSessionTarget(session, { ...target, cmdLabel: 'Shell: db' })).toBe(false);
    expect(sameSessionTarget(session, { ...target, username: 'bob' })).toBe(false);
    expect(sameSessionTarget(undefined, target)).toBe(false);
  });

  it('treats a missing command label on either side as the same (a login shell)', () => {
    expect(sameSessionTarget({ ...session, cmdLabel: '' }, { ...target, cmdLabel: undefined })).toBe(true);
    expect(sameSessionTarget({ ...session, cmdLabel: '' }, { ...target, cmdLabel: 'Shell: web' })).toBe(false);
  });
});

describe('detachedTtlMs', () => {
  it('keeps a detached shell for 15 minutes by default', () => {
    expect(detachedTtlMs({})).toBe(DEFAULT_DETACHED_TTL_MS);
    expect(detachedTtlMs(undefined)).toBe(DEFAULT_DETACHED_TTL_MS);
    expect(detachedTtlMs({ WS_DETACHED_TTL_MS: '' })).toBe(DEFAULT_DETACHED_TTL_MS);
    expect(detachedTtlMs({ WS_DETACHED_TTL_MS: 'nope' })).toBe(DEFAULT_DETACHED_TTL_MS);
  });

  it('clamps a configured timeout to a minute..an hour', () => {
    expect(detachedTtlMs({ WS_DETACHED_TTL_MS: '120000' })).toBe(120000);
    expect(detachedTtlMs({ WS_DETACHED_TTL_MS: '1' })).toBe(MIN_DETACHED_TTL_MS);
    expect(detachedTtlMs({ WS_DETACHED_TTL_MS: String(24 * 60 * 60 * 1000) })).toBe(MAX_DETACHED_TTL_MS);
  });
});
