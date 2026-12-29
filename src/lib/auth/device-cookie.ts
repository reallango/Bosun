/**
 * OWASP "known device" cookie for password sign-ins.
 *
 * The cookie is not authentication. It only selects a rate-limit bucket, so a
 * browser that signed in successfully before can still sign in while its
 * address is locked by other people behind the same router, proxy or tunnel.
 *
 * The value is a small JSON list (at most MAX_ENTRIES users, so one browser can
 * be shared) signed with HMAC-SHA-256 using a key derived from the cluster-wide
 * session secret with a separate label. Every node with the same AUTH_SECRET
 * accepts it. Each entry is bound to the user's current password hash with a
 * keyed digest, so a password change or reset invalidates it; the digest is
 * never a usable hash of the password (the HMAC key is secret).
 *
 * Malformed, forged, oversized or expired values are simply "not known": they
 * never cause an error and never grant anything.
 */
import crypto from 'crypto';
import type { NextResponse } from 'next/server';
import { authSecret } from './jwt';
import { cookieOptions } from './cookies';

export const DEVICE_COOKIE_NAME = 'bosun_device';
export const DEVICE_MAX_AGE = 90 * 24 * 60 * 60;

const MAX_COOKIE_LENGTH = 4096;
const MAX_ENTRIES = 5;
const MAX_AGE_MS = DEVICE_MAX_AGE * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const KEY_LABEL = 'bosun-device-cookie-v1';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAG_RE = /^[A-Za-z0-9_-]{43}$/;
const DEVICE_ID_RE = TAG_RE;
const INVALID: ParsedDeviceCookie = { valid: false, entries: [] };

export interface DeviceCookieUser {
  id: string;
  username: string;
  password_hash: string;
}

export interface DeviceEntry {
  userId: string;
  deviceId: string;
  issuedAt: number;
  passwordTag: string;
  usernameTag: string;
}

export interface ParsedDeviceCookie {
  valid: boolean;
  entries: DeviceEntry[];
}

interface CookieRequest {
  cookies: { get(name: string): { value: string } | undefined };
}

function deviceKey(): Buffer {
  return crypto.createHmac('sha256', authSecret()).update(KEY_LABEL).digest();
}

function tag(value: string): string {
  return crypto.createHmac('sha256', deviceKey()).update(value).digest('base64url');
}

function usernameTag(username: string): string {
  return tag(`user:${username}`);
}

function passwordTag(passwordHash: string): string {
  return tag(`pw:${passwordHash}`);
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

function isBase64Url(value: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
  return Buffer.from(value, 'base64url').toString('base64url') === value;
}

function isFresh(entry: DeviceEntry, now: number): boolean {
  return entry.issuedAt <= now + CLOCK_SKEW_MS && now - entry.issuedAt <= MAX_AGE_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEntries(json: string): DeviceEntry[] | null {
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const payloadKeys = Object.keys(payload).sort();
  if (payloadKeys.length !== 2 || payloadKeys[0] !== 'e' || payloadKeys[1] !== 'v') return null;
  if (payload.v !== 1 || !Array.isArray(payload.e) || payload.e.length < 1 || payload.e.length > MAX_ENTRIES) return null;

  const seen = new Set<string>();
  const entries: DeviceEntry[] = [];
  for (const raw of payload.e) {
    if (!isRecord(raw)) return null;
    const keys = Object.keys(raw).sort();
    if (keys.length !== 5 || keys.join(',') !== 'd,h,n,t,u') return null;
    if (typeof raw.u !== 'string' || !UUID_RE.test(raw.u)) return null;
    if (typeof raw.d !== 'string' || !DEVICE_ID_RE.test(raw.d)) return null;
    if (typeof raw.t !== 'number' || !Number.isSafeInteger(raw.t) || raw.t < 0) return null;
    if (typeof raw.h !== 'string' || !TAG_RE.test(raw.h)) return null;
    if (typeof raw.n !== 'string' || !TAG_RE.test(raw.n)) return null;
    if (seen.has(raw.u)) return null;
    seen.add(raw.u);
    entries.push({ userId: raw.u, deviceId: raw.d, issuedAt: raw.t, passwordTag: raw.h, usernameTag: raw.n });
  }
  return entries;
}

/** Strict parse of a cookie value. Never throws; anything wrong is "not known". */
export function parseDeviceCookieValue(value: unknown): ParsedDeviceCookie {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_COOKIE_LENGTH) return INVALID;
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return INVALID;
  const payloadB64 = parts[1];
  const macB64 = parts[2];
  if (!isBase64Url(payloadB64) || !isBase64Url(macB64)) return INVALID;

  let expected: Buffer;
  try {
    expected = crypto.createHmac('sha256', deviceKey()).update(`v1.${payloadB64}`).digest();
  } catch {
    return INVALID;
  }
  const given = Buffer.from(macB64, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return INVALID;

  const entries = parseEntries(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  return entries ? { valid: true, entries } : INVALID;
}

export function parseDeviceCookie(request: CookieRequest): ParsedDeviceCookie {
  return parseDeviceCookieValue(request.cookies.get(DEVICE_COOKIE_NAME)?.value);
}

/** The signed-in user's entry in this cookie, or null when it is not for this account. */
export function findDeviceEntry(parsed: ParsedDeviceCookie, username: string, now = Date.now()): DeviceEntry | null {
  if (!parsed.valid) return null;
  const expected = usernameTag(username);
  let match: DeviceEntry | null = null;
  for (const entry of parsed.entries) {
    // Compare every entry, even after a match, so the loop does not reveal which one matched.
    if (safeEqual(entry.usernameTag, expected) && isFresh(entry, now) && !match) match = entry;
  }
  return match;
}

/** Does this entry belong to `user` and still match the current password? */
export function verifyDeviceEntry(entry: DeviceEntry, user: DeviceCookieUser, now = Date.now()): boolean {
  return safeEqual(entry.userId, user.id)
    && safeEqual(entry.usernameTag, usernameTag(user.username))
    && safeEqual(entry.passwordTag, passwordTag(user.password_hash))
    && isFresh(entry, now);
}

function sign(entries: DeviceEntry[]): string {
  const wire = entries.map(e => ({ u: e.userId, d: e.deviceId, t: e.issuedAt, h: e.passwordTag, n: e.usernameTag }));
  const payloadB64 = Buffer.from(JSON.stringify({ v: 1, e: wire }), 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', deviceKey()).update(`v1.${payloadB64}`).digest('base64url');
  return `v1.${payloadB64}.${mac}`;
}

/**
 * Value for a successful sign-in: keep the user's device id (so its bucket
 * survives sign-out and re-login), renew its issue time, keep other users'
 * fresh entries and cap the list.
 */
export function buildDeviceCookieValue(existing: DeviceEntry[], user: DeviceCookieUser, now = Date.now()): string {
  const current = existing.find(e => verifyDeviceEntry(e, user, now));
  const deviceId = current?.deviceId ?? crypto.randomBytes(32).toString('base64url');
  const entry: DeviceEntry = {
    userId: user.id,
    deviceId,
    issuedAt: now,
    passwordTag: passwordTag(user.password_hash),
    usernameTag: usernameTag(user.username),
  };
  const others = existing
    .filter(e => !safeEqual(e.userId, user.id) && isFresh(e, now))
    .sort((a, b) => b.issuedAt - a.issuedAt)
    .slice(0, MAX_ENTRIES - 1);
  return sign([entry, ...others]);
}

/** Set the renewed cookie on a successful password sign-in (after MFA when the account has it). */
export function setKnownDeviceCookie(
  request: CookieRequest,
  response: NextResponse,
  user: DeviceCookieUser,
  now = Date.now(),
): void {
  const existing = parseDeviceCookie(request);
  response.cookies.set(
    DEVICE_COOKIE_NAME,
    buildDeviceCookieValue(existing.valid ? existing.entries : [], user, now),
    cookieOptions(DEVICE_MAX_AGE),
  );
}
