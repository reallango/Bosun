import { describe, expect, it } from 'vitest';
import { DEFAULT_CONNECT_TTL_SEC, MAX_CONNECT_TTL_SEC, MIN_CONNECT_TTL_SEC, connectTtlSec, idleTimeoutMs, sessionConnectable, sessionUsable } from './session';

describe('connectTtlSec', () => {
  it('defaults and clamps the connect window', () => {
    expect(connectTtlSec({})).toBe(DEFAULT_CONNECT_TTL_SEC);
    expect(connectTtlSec({ DISPLAY_CONNECT_TTL_SEC: 'nope' })).toBe(DEFAULT_CONNECT_TTL_SEC);
    expect(connectTtlSec({ DISPLAY_CONNECT_TTL_SEC: '1' })).toBe(MIN_CONNECT_TTL_SEC);
    expect(connectTtlSec({ DISPLAY_CONNECT_TTL_SEC: '999999' })).toBe(MAX_CONNECT_TTL_SEC);
    expect(connectTtlSec({ DISPLAY_CONNECT_TTL_SEC: '90' })).toBe(90);
  });
});

describe('idleTimeoutMs', () => {
  it('defaults to ten minutes and clamps to 30 s..1 h', () => {
    expect(idleTimeoutMs({})).toBe(10 * 60 * 1000);
    expect(idleTimeoutMs({ DISPLAY_IDLE_MS: '1' })).toBe(30 * 1000);
    expect(idleTimeoutMs({ DISPLAY_IDLE_MS: '99999999' })).toBe(60 * 60 * 1000);
    expect(idleTimeoutMs({ DISPLAY_IDLE_MS: '60000' })).toBe(60000);
  });
});

describe('sessionUsable', () => {
  const now = 1_000_000;
  const base = { userId: 'user-1', expiresAt: now + 1000, closedAt: null };

  it('accepts its owner inside the connect window', () => {
    expect(sessionUsable(base, 'user-1', now)).toBe(true);
  });

  it('refuses another principal, an expired session and a closed one', () => {
    expect(sessionUsable(base, 'user-2', now)).toBe(false);
    expect(sessionUsable({ ...base, expiresAt: now }, 'user-1', now)).toBe(false);
    expect(sessionUsable({ ...base, expiresAt: now - 1 }, 'user-1', now)).toBe(false);
    expect(sessionUsable({ ...base, closedAt: now - 5 }, 'user-1', now)).toBe(false);
    expect(sessionUsable(base, '', now)).toBe(false);
  });
});

describe('sessionConnectable', () => {
  const now = 1_000_000;
  const base = { userId: 'user-1', expiresAt: now + 1000, closedAt: null, usedAt: null };

  it('allows only the first connect for a single-use session', () => {
    expect(sessionConnectable(base, 'user-1', now)).toBe(true);
    expect(sessionConnectable({ ...base, usedAt: now - 1 }, 'user-1', now)).toBe(false);
    expect(sessionConnectable({ ...base, closedAt: now - 1 }, 'user-1', now)).toBe(false);
    expect(sessionConnectable({ ...base, expiresAt: now }, 'user-1', now)).toBe(false);
  });
});
