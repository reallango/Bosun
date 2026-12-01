'use strict';

/**
 * A small Docker Registry v2 client that runs inside Bosun, so an image update check never sends a token to a host.
 *
 * The check is one `HEAD /v2/<repo>/manifests/<tag>` with the media types of an OCI index, a Docker manifest list and a
 * manifest v2; the answer's `Docker-Content-Digest` is the digest the registry has for that tag. A 401 is answered by
 * reading the `WWW-Authenticate: Bearer ...` challenge and getting a token from its realm (basic auth with a Registry
 * login when one applies, anonymous otherwise), then retrying once. Bearer tokens are kept in memory per registry, login
 * and scope until they expire.
 *
 * Plain CommonJS: poller.js loads it with node, the Next.js runtime imports the same file.
 */

const {
  DOCKER_HUB, normalizeRegistry, parseLimitHeader, parseRemainingHeader,
} = require('./registry-budget');

/** Docker Hub's API host is not the name a person writes in an image reference. */
const DOCKER_API_HOST = 'registry-1.docker.io';
const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const DEFAULT_TIMEOUT_MS = 15000;
const TOKEN_FALLBACK_SEC = 300;

/** True for a registry on the host itself (Bosun's container cannot reach it). */
function isLoopbackRegistry(registry) {
  let host = String(registry == null ? '' : registry).trim().replace(/^https?:\/\//i, '').split('/')[0];
  if (host.startsWith('[')) host = host.slice(0, host.indexOf(']') + 1);
  else host = host.split(':')[0];
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
}

/** The host that serves the v2 API for a registry name. */
function apiHostFor(registry) {
  return normalizeRegistry(registry) === DOCKER_HUB ? DOCKER_API_HOST : normalizeRegistry(registry);
}

/** True for the first path segment of a reference that names a registry (a dot, a port or localhost). */
function isRegistryHost(segment) {
  const s = String(segment || '');
  return s === 'localhost' || s.includes('.') || s.includes(':');
}

/**
 * Split an image reference into the registry, the repository (the namespace Docker Hub requires included) and the tag.
 * Docker Hub names are normalised like registry-budget.normalizeRegistry and the old image_updates awk: `busybox`,
 * `library/busybox`, `docker.io/library/busybox` and `index.docker.io/library/busybox` all mean the repository
 * `library/busybox` on docker.io. A digest (`repo@sha256:...`) is not a tag lookup; the tag is `latest`.
 */
function parseImageRef(ref) {
  let r = String(ref == null ? '' : ref).trim().replace(/^https?:\/\//i, '').split('@')[0];
  let registry = DOCKER_HUB;
  const slash = r.indexOf('/');
  if (slash !== -1) {
    const first = r.slice(0, slash);
    if (isRegistryHost(first)) {
      registry = normalizeRegistry(first);
      r = r.slice(slash + 1);
    }
  }
  if (registry === DOCKER_HUB) {
    r = r.replace(/^library\//, '');
    if (!r.includes('/')) r = `library/${r}`;
  }
  let tag = 'latest';
  const lastSlash = r.lastIndexOf('/');
  const colon = r.lastIndexOf(':');
  if (colon > lastSlash) {
    tag = r.slice(colon + 1);
    r = r.slice(0, colon);
  }
  return { registry, repository: r, tag: tag || 'latest' };
}

/** A header value from a fetch Response, a Headers instance or a plain object (case-insensitive). */
function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v == null ? null : String(v);
  }
  const want = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === want) {
      const v = headers[key];
      return v == null ? null : String(v);
    }
  }
  return null;
}

/** The parameters of a `Bearer realm="...",service="...",scope="..."` challenge. */
function parseChallenge(raw) {
  if (!raw) return null;
  const m = /^\s*Bearer\s+(.+)$/i.exec(String(raw));
  if (!m) return null;
  const params = {};
  for (const part of m[1].matchAll(/([A-Za-z][A-Za-z0-9_-]*)="([^"]*)"/g)) params[part[1].toLowerCase()] = part[2];
  return params.realm ? params : null;
}

/** The rate-limit headers of a response, as the budget stores them. */
function rateLimitOf(headers) {
  const limit = parseLimitHeader(headerValue(headers, 'ratelimit-limit'));
  const remaining = parseRemainingHeader(headerValue(headers, 'ratelimit-remaining'));
  if (!limit && !remaining) return null;
  return {
    limit: limit ? limit.limit : null,
    windowSec: limit && limit.windowSec ? limit.windowSec : remaining ? remaining.windowSec : null,
    remaining: remaining ? remaining.remaining : null,
  };
}

function mergeRateLimit(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return {
    limit: b.limit != null ? b.limit : a.limit,
    windowSec: b.windowSec != null ? b.windowSec : a.windowSec,
    remaining: b.remaining != null ? b.remaining : a.remaining,
  };
}

/**
 * A registry client. `fetchImpl` and `now` (milliseconds) are injectable for tests. Every answer is a plain object with
 * a `kind`; no token ever reaches it, and no token is included in an error.
 */
function createRegistryClient({ fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('a fetch implementation is required');
  const tokens = new Map();

  async function request(url, init = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function tokenKey(registry, login, scope) {
    return `${registry}|${login ? login.id || login.username || 'login' : 'anonymous'}|${scope || ''}`;
  }

  async function getToken({ registry, login, challenge }) {
    const key = tokenKey(registry, login, challenge.scope);
    const hit = tokens.get(key);
    if (hit && hit.expiresAt > now()) return { kind: 'ok', token: hit.token };

    let url;
    try {
      url = new URL(challenge.realm);
    } catch {
      return { kind: login ? 'login_rejected' : 'error', reason: 'invalid_realm' };
    }
    // Never send Basic credentials to a plain-http token service. Anonymous requests may only follow http when the
    // registry itself was reached over http; Bosun always uses https, so a realm must be https too.
    if (url.protocol !== 'https:') return { kind: login ? 'login_rejected' : 'error', reason: 'insecure_realm' };
    if (challenge.service) url.searchParams.set('service', challenge.service);
    if (challenge.scope) url.searchParams.set('scope', challenge.scope);
    const headers = {};
    if (login && login.token) {
      headers.Authorization = `Basic ${Buffer.from(`${login.username || ''}:${login.token}`).toString('base64')}`;
    }
    let res;
    try {
      res = await request(url.toString(), { method: 'GET', headers });
    } catch (err) {
      return { kind: err && err.name === 'AbortError' ? 'timeout' : 'unreachable' };
    }
    const rateLimit = rateLimitOf(res.headers);
    if (res.status === 401 || res.status === 403) return { kind: 'login_rejected', status: res.status, rateLimit };
    if (res.status === 429) return { kind: 'rate_limited', status: 429, rateLimit };
    if (!res.ok) return { kind: 'error', status: res.status, rateLimit };
    let body;
    try {
      body = await res.json();
    } catch {
      return { kind: 'error', status: res.status, rateLimit };
    }
    const token = body && (body.token || body.access_token);
    if (!token) return { kind: 'error', status: res.status, rateLimit };
    const expiresIn = Number(body.expires_in);
    const seconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : TOKEN_FALLBACK_SEC;
    tokens.set(key, { token, expiresAt: now() + Math.max(30, seconds - 30) * 1000 });
    return { kind: 'ok', token, rateLimit };
  }

  /**
   * HEAD one manifest. Answers `{kind:'ok', digest, rateLimit}` or one of `login_rejected`, `rate_limited`,
   * `not_found`, `unreachable`, `timeout`, `error`. `login` is `{ id, username, token }` or null for anonymous.
   * @param {{ registry: string, repository: string, tag?: string, login?: { id?: string, username?: string, token?: string } | null }} opts
   */
  async function headManifest({ registry, repository, tag = 'latest', login = null }) {
    if (isLoopbackRegistry(registry)) return { kind: 'local_registry' };
    const host = apiHostFor(registry);
    const url = `https://${host}/v2/${repository}/manifests/${encodeURIComponent(tag)}`;
    const accept = { Accept: ACCEPT };
    let res;
    try {
      res = await request(url, { method: 'HEAD', headers: accept });
    } catch (err) {
      return { kind: err && err.name === 'AbortError' ? 'timeout' : 'unreachable' };
    }
    let rateLimit = rateLimitOf(res.headers);

    if (res.status === 401) {
      const challenge = parseChallenge(headerValue(res.headers, 'www-authenticate'));
      if (!challenge) return { kind: 'login_rejected', status: 401, rateLimit };
      const token = await getToken({ registry, login, challenge });
      rateLimit = mergeRateLimit(rateLimit, token.rateLimit);
      if (token.kind !== 'ok') return { ...token, rateLimit };
      try {
        res = await request(url, { method: 'HEAD', headers: { ...accept, Authorization: `Bearer ${token.token}` } });
      } catch (err) {
        return { kind: err && err.name === 'AbortError' ? 'timeout' : 'unreachable' };
      }
      rateLimit = mergeRateLimit(rateLimit, rateLimitOf(res.headers));
    }

    if (res.status === 429) return { kind: 'rate_limited', status: 429, rateLimit };
    if (res.status === 401 || res.status === 403) return { kind: 'login_rejected', status: res.status, rateLimit };
    if (res.status === 404) return { kind: 'not_found', status: 404, rateLimit };
    if (!res.ok) return { kind: 'error', status: res.status, rateLimit };
    const digest = headerValue(res.headers, 'docker-content-digest');
    if (!digest) return { kind: 'error', status: res.status, rateLimit };
    return { kind: 'ok', digest: String(digest), rateLimit };
  }

  return { headManifest, tokenCache: tokens };
}

module.exports = {
  DOCKER_API_HOST,
  ACCEPT,
  DEFAULT_TIMEOUT_MS,
  apiHostFor,
  isLoopbackRegistry,
  parseImageRef,
  parseChallenge,
  headerValue,
  rateLimitOf,
  createRegistryClient,
};
