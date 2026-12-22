/**
 * OIDC provider client: discovery, JWKS, code exchange and ID token
 * verification. Everything is fetched backchannel with a timeout, no redirects
 * and a size cap; keys and the discovery document are cached in memory.
 *
 * The ID token is always verified (signature included), even though it came
 * from the token endpoint over TLS (guide R3).
 */
import crypto from 'crypto';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK, type JWTPayload } from 'jose';

export const FETCH_TIMEOUT_MS = 8_000;
export const MAX_RESPONSE_BYTES = 512 * 1024;
export const DISCOVERY_TTL_MS = 60 * 60 * 1000;
export const JWKS_TTL_MS = 60 * 60 * 1000;
/** An unknown `kid` refreshes the key set at most this often. */
export const KID_REFRESH_MIN_MS = 60 * 1000;
export const ALLOWED_ALGORITHMS = ['RS256', 'ES256', 'PS256', 'EdDSA'] as const;

export class OidcError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'OidcError';
  }
}

export interface DiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
}

export interface VerifiedIdentity {
  iss: string;
  sub: string;
  email: string | null;
  email_verified: boolean;
  name: string | null;
}

export interface JwksDocument {
  keys: JWK[];
}

interface CacheEntry<T> {
  value: T;
  fetchedAt: number;
}

const discoveryCache = new Map<string, CacheEntry<DiscoveryDocument>>();
const jwksCache = new Map<string, CacheEntry<JwksDocument> & { lastKidRefreshAt: number }>();

/** Tests use this between cases. */
export function resetProviderCache(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

async function readCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw new OidcError('provider', 'Provider response too large');
  if (!response.body) {
    const buf = await response.arrayBuffer();
    if (buf.byteLength > MAX_RESPONSE_BYTES) throw new OidcError('provider', 'Provider response too large');
    return new TextDecoder().decode(buf);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new OidcError('provider', 'Provider response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: 'application/json', ...(init.headers || {}) },
    });
  } catch {
    throw new OidcError('provider', 'The provider could not be reached');
  }
  if (response.status >= 300 && response.status < 400) throw new OidcError('provider', 'The provider answered with a redirect');
  if (!response.ok) throw new OidcError('provider', `The provider answered ${response.status}`);
  const text = await readCapped(response);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new OidcError('provider', 'The provider answered with invalid JSON');
  }
}

function requireEndpoint(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new OidcError('provider', `Discovery document has no ${label}`);
  let url: URL;
  try { url = new URL(value); } catch { throw new OidcError('provider', `Discovery document has an invalid ${label}`); }
  if (!/^https?:$/.test(url.protocol)) throw new OidcError('provider', `Discovery document has an invalid ${label}`);
  return value;
}

export async function getDiscovery(issuer: string, now = Date.now()): Promise<DiscoveryDocument> {
  const cached = discoveryCache.get(issuer);
  if (cached && now - cached.fetchedAt < DISCOVERY_TTL_MS) return cached.value;
  const raw = await fetchJson<Record<string, unknown>>(`${issuer}/.well-known/openid-configuration`);
  if (String(raw.issuer || '').replace(/\/+$/, '') !== issuer) {
    throw new OidcError('claims', 'The discovery document names a different issuer');
  }
  const doc: DiscoveryDocument = {
    issuer,
    authorization_endpoint: requireEndpoint(raw.authorization_endpoint, 'authorization endpoint'),
    token_endpoint: requireEndpoint(raw.token_endpoint, 'token endpoint'),
    jwks_uri: requireEndpoint(raw.jwks_uri, 'JWKS URI'),
    token_endpoint_auth_methods_supported: Array.isArray(raw.token_endpoint_auth_methods_supported)
      ? raw.token_endpoint_auth_methods_supported.map(String) : undefined,
  };
  discoveryCache.set(issuer, { value: doc, fetchedAt: now });
  return doc;
}

export async function getJwks(doc: DiscoveryDocument, now = Date.now()): Promise<JwksDocument> {
  const cached = jwksCache.get(doc.jwks_uri);
  if (cached && now - cached.fetchedAt < JWKS_TTL_MS) return cached.value;
  const raw = await fetchJson<JwksDocument>(doc.jwks_uri);
  if (!raw || !Array.isArray(raw.keys)) throw new OidcError('provider', 'The provider returned no keys');
  const value: JwksDocument = { keys: raw.keys };
  jwksCache.set(doc.jwks_uri, { value, fetchedAt: now, lastKidRefreshAt: cached?.lastKidRefreshAt ?? 0 });
  return value;
}

function keyMatchesAlgorithm(key: JWK, alg: string): boolean {
  if (key.alg && key.alg !== alg) return false;
  if (key.use && key.use !== 'sig') return false;
  if (alg === 'ES256') return key.kty === 'EC' && (!key.crv || key.crv === 'P-256');
  if (alg === 'EdDSA') return key.kty === 'OKP';
  return key.kty === 'RSA';
}

async function resolveKey(doc: DiscoveryDocument, kid: string | undefined, alg: string, now = Date.now()) {
  let jwks = await getJwks(doc, now);
  let key = jwks.keys.find(k => keyMatchesAlgorithm(k, alg) && (kid ? k.kid === kid : true));
  if (!key && kid) {
    // Unknown kid: refresh at most once a minute, so a flood of bogus kids cannot hammer the provider.
    const cached = jwksCache.get(doc.jwks_uri);
    if (cached && now - cached.lastKidRefreshAt >= KID_REFRESH_MIN_MS) {
      cached.lastKidRefreshAt = now;
      const fresh = await fetchJson<JwksDocument>(doc.jwks_uri);
      if (fresh && Array.isArray(fresh.keys)) {
        jwks = { keys: fresh.keys };
        jwksCache.set(doc.jwks_uri, { value: jwks, fetchedAt: now, lastKidRefreshAt: now });
        key = jwks.keys.find(k => keyMatchesAlgorithm(k, alg) && k.kid === kid);
      }
    }
  }
  if (!key) throw new OidcError('signature', 'No provider key matches the token');
  try {
    return await importJWK(key, alg);
  } catch {
    throw new OidcError('signature', 'The provider key could not be imported');
  }
}

export interface VerifyOptions {
  issuer: string;
  clientId: string;
  idToken: string;
  nonce: string;
  now?: number;
}

/** Full verification (R2/R3): algorithm allowlist, signature, iss, aud/azp, exp/nbf/iat, nonce, sub. */
export async function verifyIdToken(options: VerifyOptions): Promise<VerifiedIdentity> {
  const now = options.now ?? Date.now();
  let header: { alg?: string; kid?: string };
  try {
    header = decodeProtectedHeader(options.idToken);
  } catch {
    throw new OidcError('signature', 'The ID token is not a JWT');
  }
  const alg = String(header.alg || '');
  if (!ALLOWED_ALGORITHMS.includes(alg as (typeof ALLOWED_ALGORITHMS)[number])) {
    throw new OidcError('signature', `ID token algorithm ${alg || '(none)'} is not allowed`);
  }

  const doc = await getDiscovery(options.issuer, now);
  const key = await resolveKey(doc, header.kid, alg, now);

  let payload: JWTPayload;
  try {
    const result = await jwtVerify(options.idToken, key, {
      issuer: options.issuer,
      audience: options.clientId,
      algorithms: [alg],
      clockTolerance: 60,
      currentDate: new Date(now),
    });
    payload = result.payload;
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (/issuer/i.test(message)) throw new OidcError('claims', 'The ID token issuer does not match');
    if (/audience|aud/i.test(message)) throw new OidcError('claims', 'The ID token audience does not match');
    if (/exp/i.test(message)) throw new OidcError('claims', 'The ID token has expired');
    if (/nbf/i.test(message)) throw new OidcError('claims', 'The ID token is not valid yet');
    throw new OidcError('signature', 'The ID token signature is not valid');
  }

  const audiences = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
  if (payload.azp !== undefined && payload.azp !== options.clientId) throw new OidcError('claims', 'The ID token was issued to another client');
  if (audiences.length > 1 && payload.azp !== options.clientId) throw new OidcError('claims', 'The ID token has several audiences without a matching azp');

  if (payload.exp === undefined || !Number.isFinite(Number(payload.exp))) {
    throw new OidcError('claims', 'The ID token has no expiry');
  }
  const iat = Number(payload.iat);
  if (!Number.isFinite(iat) || iat > now / 1000 + 60) throw new OidcError('claims', 'The ID token issue time is not valid');
  const nbf = payload.nbf === undefined ? null : Number(payload.nbf);
  if (nbf !== null && (!Number.isFinite(nbf) || nbf > now / 1000 + 60)) throw new OidcError('claims', 'The ID token is not valid yet');

  if (!timingSafeEqual(options.nonce, String(payload.nonce || ''))) throw new OidcError('claims', 'The ID token nonce does not match');

  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  if (!sub) throw new OidcError('claims', 'The ID token has no subject');

  return {
    iss: String(payload.iss),
    sub,
    email: typeof payload.email === 'string' && payload.email ? payload.email : null,
    email_verified: payload.email_verified === true,
    name: typeof payload.name === 'string' ? payload.name : null,
  };
}

function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function randomUrlSafe(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export interface AuthorizationUrlOptions {
  discovery: DiscoveryDocument;
  clientId: string;
  redirectUri: string;
  scopes: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}

export function authorizationUrl(o: AuthorizationUrlOptions): string {
  const url = new URL(o.discovery.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', o.clientId);
  url.searchParams.set('redirect_uri', o.redirectUri);
  url.searchParams.set('scope', o.scopes);
  url.searchParams.set('state', o.state);
  url.searchParams.set('nonce', o.nonce);
  url.searchParams.set('code_challenge', o.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export interface ExchangeOptions {
  discovery: DiscoveryDocument;
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}

/** Redeem the authorization code at the token endpoint. Returns only the ID token (no provider tokens are stored). */
export async function exchangeCode(o: ExchangeOptions): Promise<string> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: o.code,
    redirect_uri: o.redirectUri,
    code_verifier: o.codeVerifier,
    client_id: o.clientId,
  });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
  const methods = o.discovery.token_endpoint_auth_methods_supported;
  // Prefer client_secret_post when the provider lists it (Cloudflare Access does); Basic is the OIDC default.
  if (methods && methods.includes('client_secret_post')) {
    body.set('client_secret', o.clientSecret);
  } else {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(o.clientId)}:${encodeURIComponent(o.clientSecret)}`).toString('base64')}`;
  }

  let response: Response;
  try {
    response = await fetch(o.discovery.token_endpoint, {
      method: 'POST',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: 'application/json', ...headers },
      body: body.toString(),
    });
  } catch {
    throw new OidcError('exchange', 'The provider could not be reached to exchange the code');
  }
  if (response.status >= 300 && response.status < 400) throw new OidcError('exchange', 'The token endpoint answered with a redirect');
  const text = await readCapped(response).catch(() => '');
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* handled below */ }
  if (!response.ok || typeof json.id_token !== 'string' || !json.id_token) {
    throw new OidcError('exchange', 'The token endpoint did not return an ID token');
  }
  return json.id_token;
}
