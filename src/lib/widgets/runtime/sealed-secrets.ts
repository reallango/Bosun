/**
 * Sealed placeholders for secret values shown to people. A read output gets `bosun-sealed:<token>` instead of a secret: the
 * token holds the value encrypted (AES-256-GCM with a key derived from the cluster's master key), bound to one server and one
 * target (the container or stack it was read from) and valid for a day. An edit form can send the token back unchanged; the
 * server opens it again only for the same server and target, so a token read from one container cannot be planted in another.
 */
import crypto from 'crypto';
import { isSecretKey, maskArgs, maskCommandLine, maskComposeText, maskEnvText, type Replacer } from './mask-secrets';
import { SECRET_HANDLE_PREFIX } from '@/lib/secrets/generate';

export interface SealScope { serverId: string; target: string }

export const SEALED_RE = /bosun-sealed:([A-Za-z0-9_-]{16,})/g;
const PREFIX = 'bosun-sealed:';
const DAY_MS = 24 * 60 * 60 * 1000;
const UNUSABLE = 'A hidden value can no longer be used: enter it again.';

const keyCache = new Map<string, Buffer>();
function keyFor(masterKey: string): Buffer {
  let k = keyCache.get(masterKey);
  if (!k) { k = crypto.createHash('sha256').update(`bosun-sealed-secrets:${masterKey}`).digest(); keyCache.set(masterKey, k); }
  return k;
}

export function sealValue(value: string, scope: SealScope, masterKey: string, ttlMs = DAY_MS): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(masterKey), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify({ v: value, s: scope.serverId, t: scope.target, e: Date.now() + ttlMs }), 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

export function openSealed(body: string, scope: SealScope, masterKey: string): string {
  let p: { v?: unknown; s?: unknown; t?: unknown; e?: unknown };
  try {
    const raw = Buffer.from(body, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(masterKey), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    p = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
  } catch {
    throw new Error(UNUSABLE);
  }
  if (typeof p.v !== 'string' || p.s !== scope.serverId || p.t !== scope.target || typeof p.e !== 'number' || p.e < Date.now()) throw new Error(UNUSABLE);
  return p.v;
}

/** A copy of any JSON-like value with the secrets in it replaced (see mask-secrets for the rules). Sealed values stay as they are. */
export function maskDeep<T>(data: T, replace: Replacer): T {
  const keep: Replacer = (v, n) => (v.startsWith(PREFIX) ? v : replace(v, n));
  const str = (s: string) => (s.includes('\n') ? maskEnvText(maskComposeText(s, keep), keep) : maskCommandLine(s, keep));
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') return str(x);
    if (Array.isArray(x)) return x.length && x.every(i => typeof i === 'string') ? maskArgs(x as string[], keep) : x.map(walk);
    if (x && typeof x === 'object') {
      return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, v]) => [k,
        typeof v === 'string' && v !== '' && isSecretField(k) ? keep(v, k) : walk(v)]));
    }
    return x;
  };
  return walk(data) as T;
}

/**
 * A field of structured data whose whole value is a secret: a secret-looking name that is not about one (a credential's name or
 * id, an auth method, a token file path, a key count). Environment entries and arguments use the wider isSecretKey rule.
 */
export function isSecretField(key: string): boolean {
  if (!isSecretKey(key)) return false;
  return !/credential|(^|[_.-])(id|ids|name|names|type|kind|method|mode|ref|count|file|path|set|enabled|required|hint|label|source|expires?|at)$|^has[_A-Z]|^is[_A-Z]/i.test(key);
}

export function sealDeep<T>(data: T, scope: SealScope, masterKey: string): T {
  return maskDeep(data, v => sealValue(v, scope, masterKey));
}

export const SECRET_HANDLE_REFUSED = 'A secret handle cannot be used here: only an approved sink (the remote console) can resolve it.';

/** A copy with every sealed placeholder opened again; the opened values are added to `opened`. Throws when one cannot be opened for this scope. */
export function unsealDeep<T>(data: T, scope: SealScope, masterKey: string, opened: string[] = []): T {
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') {
      // A secret handle belongs to an approved sink (display.type). Action parameters and dataset arguments are not one.
      if (x.startsWith(SECRET_HANDLE_PREFIX)) throw new Error(SECRET_HANDLE_REFUSED);
      return x.includes(PREFIX) ? x.replace(SEALED_RE, (_m, body: string) => { const v = openSealed(body, scope, masterKey); opened.push(v); return v; }) : x;
    }
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, v]) => [k, walk(v)]));
    return x;
  };
  return walk(data) as T;
}

/** True when a value somewhere is a `secret:<name>` handle (so a non-approved sink can refuse it explicitly). */
export function hasSecretHandleValue(data: unknown): boolean {
  if (typeof data === 'string') return data.startsWith(SECRET_HANDLE_PREFIX);
  if (Array.isArray(data)) return data.some(hasSecretHandleValue);
  if (data && typeof data === 'object') return Object.values(data as Record<string, unknown>).some(hasSecretHandleValue);
  return false;
}

/** True when the value holds a sealed placeholder somewhere. */
export function hasSealed(data: unknown): boolean {
  return JSON.stringify(data ?? null).includes(PREFIX);
}

export const REVEAL_ARG = 'reveal_secrets';

interface TargetLike { target?: { param: string } }

/** The container or stack a dataset or action is about ('' when none). */
export function targetName(spec: TargetLike, args: unknown): string {
  const param = spec.target?.param;
  if (!param || !args || typeof args !== 'object' || Array.isArray(args)) return '';
  const v = (args as Record<string, unknown>)[param];
  return typeof v === 'string' ? v : '';
}

/** The arguments without `reveal_secrets`, and whether it was asked for. */
export function takeReveal(rawArgs: unknown): { args: Record<string, unknown>; reveal: boolean } {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...(rawArgs as Record<string, unknown>) } : {};
  const reveal = args[REVEAL_ARG] === true;
  delete args[REVEAL_ARG];
  return { args, reveal };
}

/** Real values may be shown only by datasets that already need more than a view permission. */
export function revealAllowed(permission: string): boolean {
  return !/(^|\.)view$/i.test(permission);
}
