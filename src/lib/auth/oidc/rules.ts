/**
 * Validation rules for the OIDC settings and handshake inputs. Pure functions,
 * so the settings API and the login page can share them and tests need no
 * database.
 */
import crypto from 'crypto';

/** RFC 7230 token: the grammar of an HTTP header name. */
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** A scope token (RFC 6749 section 3.3). */
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

export const DEFAULT_DISPLAY_NAME = 'Single sign-on';
export const DEFAULT_SCOPES = 'openid email profile';
export const DEFAULT_HINT_HEADER = 'Cf-Access-Jwt-Assertion';
export const MAX_DISPLAY_NAME = 100;

export function isValidHeaderName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 && HEADER_NAME_RE.test(value);
}

export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

/** http is allowed only for localhost, or with the test-only OIDC_ALLOW_HTTP_ISSUER=1. */
export function httpAllowedForTest(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.OIDC_ALLOW_HTTP_ISSUER || '').toLowerCase();
  return value === '1' || value === 'true';
}

export interface UrlCheck {
  url: string | null;
  error: string | null;
}

/** An absolute http(s) URL with no query or fragment; https unless localhost or the test flag. */
export function checkAbsoluteUrl(raw: unknown, label: string, env: NodeJS.ProcessEnv = process.env): UrlCheck {
  const value = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!value) return { url: null, error: `${label} is required` };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { url: null, error: `${label} must be a full URL such as https://login.example.com` };
  }
  if (!/^https?:$/.test(parsed.protocol)) return { url: null, error: `${label} must start with https://` };
  if (parsed.username || parsed.password) return { url: null, error: `${label} must not contain a user name or password` };
  if (parsed.search || parsed.hash) return { url: null, error: `${label} must not contain a query or fragment` };
  if (parsed.protocol === 'http:' && !isLocalHost(parsed.hostname) && !httpAllowedForTest(env)) {
    return { url: null, error: `${label} must use https (http is allowed only for localhost, or with OIDC_ALLOW_HTTP_ISSUER=1 for tests)` };
  }
  return { url: value, error: null };
}

/** The issuer is also the discovery base: trim trailing slashes so the two spellings match. */
export function normalizeIssuer(raw: unknown, env: NodeJS.ProcessEnv = process.env): UrlCheck {
  return checkAbsoluteUrl(raw, 'Issuer URL', env);
}

export function checkPublicBaseUrl(raw: unknown, env: NodeJS.ProcessEnv = process.env): UrlCheck {
  return checkAbsoluteUrl(raw, 'Public base URL', env);
}

export function normalizeScopes(raw: unknown): { scopes: string; error: string | null } {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { scopes: DEFAULT_SCOPES, error: null };
  if (value.length > 500) return { scopes: '', error: 'Scopes are too long' };
  const tokens = value.split(/\s+/).filter(Boolean);
  if (!tokens.every(t => SCOPE_TOKEN_RE.test(t))) return { scopes: '', error: 'Scopes must be space-separated tokens' };
  if (!tokens.includes('openid')) return { scopes: '', error: 'Scopes must include openid' };
  return { scopes: Array.from(new Set(tokens)).join(' '), error: null };
}

export function checkDisplayName(raw: unknown): { name: string; error: string | null } {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { name: DEFAULT_DISPLAY_NAME, error: null };
  if (value.length > MAX_DISPLAY_NAME) return { name: '', error: `Button text must be at most ${MAX_DISPLAY_NAME} characters` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return { name: '', error: 'Button text must not contain control characters' };
  return { name: value, error: null };
}

export function checkHintHeader(raw: unknown): { header: string; error: string | null } {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { header: '', error: null };
  if (!isValidHeaderName(value)) return { header: '', error: 'Hint header must be a valid HTTP header name (letters, digits and - . _)' };
  return { header: value, error: null };
}

/**
 * The post-login destination must be a path on this site: one leading slash,
 * no `//`, no scheme, no backslash, no control characters. Anything else
 * becomes `/` (R5, no open redirects).
 */
export function safeNextPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return '/';
  if (raw[0] !== '/' || raw[1] === '/') return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return '/';
  if (/^\/[^/]*:/.test(raw)) return '/';
  return raw;
}

/** Exact comparison without an early exit: both values are hashed first. */
export function timingSafeEqualString(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
