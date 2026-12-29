import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({ secret: 'test-device-secret' }));

vi.mock('@/lib/auth/jwt', () => ({
  authSecret: () => new TextEncoder().encode(h.secret),
}));

import {
  DEVICE_COOKIE_NAME, DEVICE_MAX_AGE, buildDeviceCookieValue, parseDeviceCookieValue,
  findDeviceEntry, verifyDeviceEntry, setKnownDeviceCookie,
} from './device-cookie';

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

const ALICE = { id: '11111111-1111-4111-8111-111111111111', username: 'alice', password_hash: 'scrypt:aa:bb' };
const BOB = { id: '22222222-2222-4222-8222-222222222222', username: 'bob', password_hash: 'scrypt:cc:dd' };

function cookieValue(setCookie: string): string {
  return setCookie.split(';')[0].slice(`${DEVICE_COOKIE_NAME}=`.length);
}

function signRaw(payloadJson: string, secret = h.secret): string {
  const key = crypto.createHmac('sha256', secret).update('bosun-device-cookie-v1').digest();
  const payload = Buffer.from(payloadJson, 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', key).update(`v1.${payload}`).digest('base64url');
  return `v1.${payload}.${mac}`;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('known-device cookie', () => {
  it('round-trips a signed entry for one user', () => {
    const value = buildDeviceCookieValue([], ALICE, NOW);
    const parsed = parseDeviceCookieValue(value);
    expect(parsed.valid).toBe(true);
    expect(parsed.entries).toHaveLength(1);

    const entry = findDeviceEntry(parsed, 'alice', NOW);
    expect(entry).not.toBeNull();
    expect(verifyDeviceEntry(entry!, ALICE, NOW)).toBe(true);
  });

  it('keeps several users in one browser', () => {
    let value = buildDeviceCookieValue([], ALICE, NOW);
    value = buildDeviceCookieValue(parseDeviceCookieValue(value).entries, BOB, NOW + 1000);
    const parsed = parseDeviceCookieValue(value);
    expect(parsed.entries).toHaveLength(2);
    expect(findDeviceEntry(parsed, 'alice', NOW + 1000)).not.toBeNull();
    expect(findDeviceEntry(parsed, 'bob', NOW + 1000)).not.toBeNull();
  });

  it('caps the list at five users, dropping the oldest', () => {
    let value = '';
    for (let i = 0; i < 6; i++) {
      const user = {
        id: `00000000-0000-4000-8000-00000000000${i}`,
        username: `user${i}`,
        password_hash: `scrypt:${i}`,
      };
      value = buildDeviceCookieValue(i === 0 ? [] : parseDeviceCookieValue(value).entries, user, NOW + i * 1000);
    }
    const parsed = parseDeviceCookieValue(value);
    expect(parsed.entries).toHaveLength(5);
    expect(findDeviceEntry(parsed, 'user0', NOW + 5000)).toBeNull();
    expect(findDeviceEntry(parsed, 'user5', NOW + 5000)).not.toBeNull();
  });

  it('gives nothing for another username', () => {
    const parsed = parseDeviceCookieValue(buildDeviceCookieValue([], ALICE, NOW));
    expect(findDeviceEntry(parsed, 'bob', NOW)).toBeNull();
  });

  it('rejects a forged payload', () => {
    const value = buildDeviceCookieValue([], ALICE, NOW);
    const [v, payload, mac] = value.split('.');
    const bytes = Buffer.from(payload, 'base64url');
    bytes[0] ^= 1;
    const forged = `v1.${bytes.toString('base64url')}.${mac}`;
    expect(v).toBe('v1');
    expect(parseDeviceCookieValue(forged).valid).toBe(false);
  });

  it('rejects truncated, oversized and malformed values', () => {
    const value = buildDeviceCookieValue([], ALICE, NOW);
    expect(parseDeviceCookieValue(value.split('.').slice(0, 2).join('.')).valid).toBe(false);
    expect(parseDeviceCookieValue(`v1.${'a'.repeat(5000)}.b`).valid).toBe(false);
    expect(parseDeviceCookieValue('').valid).toBe(false);
    expect(parseDeviceCookieValue(undefined).valid).toBe(false);
    expect(parseDeviceCookieValue(signRaw('not json')).valid).toBe(false);
    expect(parseDeviceCookieValue(signRaw(JSON.stringify({ v: 2, e: [] }))).valid).toBe(false);
  });

  it('rejects duplicate users and unexpected fields even with a valid MAC', () => {
    const entry = { u: ALICE.id, d: crypto.randomBytes(32).toString('base64url'), t: NOW, h: 'a'.repeat(43), n: 'b'.repeat(43) };
    expect(parseDeviceCookieValue(signRaw(JSON.stringify({ v: 1, e: [entry, entry] }))).valid).toBe(false);
    expect(parseDeviceCookieValue(signRaw(JSON.stringify({ v: 1, e: [{ ...entry, x: 1 }] }))).valid).toBe(false);
    expect(parseDeviceCookieValue(signRaw(JSON.stringify({ v: 1, e: [{ ...entry, u: 'not-a-uuid' }] }))).valid).toBe(false);
    expect(parseDeviceCookieValue(signRaw(JSON.stringify({ v: 1, e: [{ ...entry, t: 'now' }] }))).valid).toBe(false);
  });

  it('treats an expired entry as not known', () => {
    const value = buildDeviceCookieValue([], ALICE, NOW - (90 * DAY + 1));
    const parsed = parseDeviceCookieValue(value);
    expect(parsed.valid).toBe(true);
    expect(findDeviceEntry(parsed, 'alice', NOW)).toBeNull();
    expect(verifyDeviceEntry(parsed.entries[0], ALICE, NOW)).toBe(false);
  });

  it('treats a far-future issue time as not known', () => {
    const value = buildDeviceCookieValue([], ALICE, NOW + 10 * 60 * 1000);
    const parsed = parseDeviceCookieValue(value);
    expect(findDeviceEntry(parsed, 'alice', NOW)).toBeNull();
  });

  it('a password change invalidates the entry', () => {
    const parsed = parseDeviceCookieValue(buildDeviceCookieValue([], ALICE, NOW));
    const entry = findDeviceEntry(parsed, 'alice', NOW)!;
    expect(verifyDeviceEntry(entry, { ...ALICE, password_hash: 'scrypt:new' }, NOW)).toBe(false);
    // The username still selects the entry, but the password binding rejects it.
    expect(findDeviceEntry(parsed, 'alice', NOW)).not.toBeNull();
  });

  it('accepts the cookie on another node with the same secret and rejects a different secret', async () => {
    const value = buildDeviceCookieValue([], ALICE, NOW);
    vi.resetModules();
    const sameSecret = await import('./device-cookie');
    expect(sameSecret.parseDeviceCookieValue(value).valid).toBe(true);

    h.secret = 'another-cluster-secret';
    vi.resetModules();
    const otherSecret = await import('./device-cookie');
    expect(otherSecret.parseDeviceCookieValue(value).valid).toBe(false);
    h.secret = 'test-device-secret';
  });

  it('sets the same cookie attributes as the session cookies', () => {
    const request = new NextRequest('https://bosun.test/api/auth/login');
    const response = NextResponse.json({});
    setKnownDeviceCookie(request, response, ALICE, NOW);
    const setCookie = response.headers.get('set-cookie') || '';
    expect(setCookie).toContain(`${DEVICE_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=strict');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain(`Max-Age=${DEVICE_MAX_AGE}`);
  });

  it('sets Secure when COOKIE_SECURE is true', () => {
    vi.stubEnv('COOKIE_SECURE', 'true');
    const request = new NextRequest('https://bosun.test/api/auth/login');
    const response = NextResponse.json({});
    setKnownDeviceCookie(request, response, ALICE, NOW);
    expect(response.headers.get('set-cookie')).toContain('Secure');
  });

  it('renews one user and keeps the others', () => {
    const first = buildDeviceCookieValue([], ALICE, NOW);
    const request = new NextRequest('https://bosun.test/api/auth/login', {
      headers: { cookie: `${DEVICE_COOKIE_NAME}=${first}` },
    });
    const response = NextResponse.json({});
    setKnownDeviceCookie(request, response, BOB, NOW + 1000);
    const value = cookieValue(response.headers.get('set-cookie') || '');
    const parsed = parseDeviceCookieValue(value);
    expect(parsed.valid).toBe(true);
    expect(findDeviceEntry(parsed, 'alice', NOW + 1000)).not.toBeNull();
    expect(findDeviceEntry(parsed, 'bob', NOW + 1000)).not.toBeNull();
  });
});
