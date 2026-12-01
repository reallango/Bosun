'use strict';

/**
 * The server side of an image update check: pick the Registry login that applies to each registry, keep the shared
 * Docker Hub request budget, ask the registry over HTTPS (registry-client.js), compare the answer with the digest the
 * host recorded, and build the rows the widget shows.
 *
 * The host script only lists what Docker knows locally (a reference and its RepoDigests); no token and no registry
 * request ever reaches it. Plain CommonJS: poller.js runs it with node, the Next.js runtime imports the same file.
 */

const {
  DOCKER_HUB, MAX_PER_RUN, RATE_LIMIT_BACKOFF_SEC, createRegistryBudget, normalizeRegistry, registryOfImage,
} = require('./registry-budget');
const { createRegistryClient, isLoopbackRegistry, parseImageRef } = require('./registry-client');

/** The line the host scripts print with the local image list. */
const LOCAL_MARKER = 'BOSUN_REGISTRY_ROWS ';

const NOTE = {
  loginRejected: 'registry login rejected (check Docker -> Manage -> Credentials)',
  rateLimited: 'registry rate limit (add a Registry login under Docker -> Manage -> Credentials)',
  notFound: 'reference not found in the registry',
  unreachable: 'registry unreachable',
  timeout: 'registry lookup timed out',
  needsCredentials: 'needs credentials',
  builtLocally: 'built locally',
  tagMoved: 'the tag now points to another local image',
  imageId: 'created from an image ID',
  localRegistry: 'local registry on the host: not checked from Bosun',
  insecureRealm: 'registry login rejected: the token service is not HTTPS (check Docker -> Manage -> Credentials)',
  failed: 'registry lookup failed',
};

function parseObject(raw) {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function parseArray(raw) {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** The local image list a host script printed (`BOSUN_REGISTRY_ROWS {...}`), or null. */
function parseLocalImageRows(stdout) {
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(LOCAL_MARKER)) continue;
    try {
      const v = JSON.parse(line.slice(LOCAL_MARKER.length));
      if (!v || !Array.isArray(v.rows)) return null;
      return { docker_images: Number(v.docker_images) || 0, rows: v.rows };
    } catch {
      return null;
    }
  }
  return null;
}

/** The Registry login entries that apply to one server (public fields only). */
async function registryEntries({ query, packageId, serverId }) {
  const r = await query(
    'SELECT id, name, public_fields, servers, is_default, updated_at FROM widget_credentials WHERE package_id = ? AND kind = ? ORDER BY updated_at DESC, id',
    [packageId, 'registry'],
  );
  return (r.values || []).map(([id, name, fields, servers, isDefault, updatedAt]) => ({
    id: String(id),
    name: String(name),
    fields: parseObject(fields),
    servers: parseArray(servers).map(String),
    isDefault: Number(isDefault) === 1,
    updatedAt: String(updatedAt || ''),
  })).filter(e => !e.servers.length || e.servers.includes(serverId));
}

function sortLogins(a, b) {
  return (b.servers.length ? 1 : 0) - (a.servers.length ? 1 : 0)
    || String(b.updatedAt).localeCompare(String(a.updatedAt))
    || a.id.localeCompare(b.id);
}

/** The entry that applies to a registry: a server-specific one first, then the newest. */
function loginForRegistry(entries, registry) {
  const want = normalizeRegistry(registry);
  const matching = entries.filter(e => normalizeRegistry(e.fields.registry || DOCKER_HUB) === want);
  if (!matching.length) return null;
  matching.sort(sortLogins);
  return matching[0];
}

/**
 * The login that applies to each registry for one server, with its token decrypted here and nowhere else.
 * A Map registry -> { id, name, username, token }.
 */
async function registryLogins({ query, packageId, serverId, decrypt }) {
  const r = await query(
    'SELECT id, name, public_fields, secrets_enc, servers, updated_at FROM widget_credentials WHERE package_id = ? AND kind = ? ORDER BY updated_at DESC, id',
    [packageId, 'registry'],
  );
  const entries = (r.values || []).map(([id, name, fields, secrets, servers, updatedAt]) => ({
    id: String(id),
    name: String(name),
    fields: parseObject(fields),
    secrets: parseObject(secrets),
    servers: parseArray(servers).map(String),
    updatedAt: String(updatedAt || ''),
  })).filter(e => !e.servers.length || e.servers.includes(serverId));
  entries.sort(sortLogins);
  const out = new Map();
  for (const e of entries) {
    const token = e.secrets.token ? String(decrypt(e.secrets.token)) : '';
    if (!token) continue;
    const registry = normalizeRegistry(e.fields.registry || DOCKER_HUB);
    if (out.has(registry)) continue;
    out.set(registry, { id: e.id, name: e.name, username: String(e.fields.username || ''), token });
  }
  return out;
}

/** One Registry login entry by id, if it applies to the server. The token is decrypted only here. */
async function registryLoginById({ query, packageId, serverId, id, decrypt }) {
  const r = await query(
    'SELECT id, name, public_fields, secrets_enc, servers FROM widget_credentials WHERE package_id = ? AND kind = ? AND id = ?',
    [packageId, 'registry', id],
  );
  const row = (r.values || [])[0];
  if (!row) return null;
  const servers = parseArray(row[4]).map(String);
  if (servers.length && !servers.includes(serverId)) return null;
  const fields = parseObject(row[2]);
  const secrets = parseObject(row[3]);
  const token = secrets.token ? String(decrypt(secrets.token)) : '';
  if (!token) return null;
  return {
    id: String(row[0]),
    name: String(row[1]),
    registry: normalizeRegistry(fields.registry || DOCKER_HUB),
    username: String(fields.username || ''),
    token,
  };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function isoAt(seconds) {
  return new Date(Number(seconds) * 1000).toISOString();
}

function noteForResult(result, { login, maybe, registry }) {
  switch (result.kind) {
    case 'login_rejected':
      if (result.reason === 'insecure_realm' || result.reason === 'invalid_realm') return NOTE.insecureRealm;
      if (!login && maybe && registry === DOCKER_HUB) return NOTE.builtLocally;
      return login ? NOTE.loginRejected : NOTE.needsCredentials;
    case 'local_registry': return NOTE.localRegistry;
    case 'not_found':
      if (!login && maybe && registry === DOCKER_HUB) return NOTE.builtLocally;
      return NOTE.notFound;
    case 'rate_limited': return `rate limited by ${registry}`;
    case 'unreachable': return NOTE.unreachable;
    case 'timeout': return NOTE.timeout;
    default: return NOTE.failed;
  }
}

function tagMoved(row) {
  const tag = String(row.tag_id || '');
  const image = String(row.image_id || '');
  return !!tag && !!image && tag !== image;
}

/**
 * Check the local rows against their registries. `local` is `{ rows, docker_images }` from parseLocalImageRows.
 * `decrypt` turns a stored secret into the token. `client` is injectable for tests; one is made otherwise.
 *
 * Answers `{ rows, summary }`: the rows the widget shows (with `registry` and `login`) and the numbers for the
 * Overview tile and the state probe.
 */
async function checkRegistryImages({
  query, execute, packageId, serverId, cacheSec = 0, local, now = Math.floor(Date.now() / 1000),
  decrypt, client = undefined, maxPerRun = MAX_PER_RUN, concurrency = 4,
}) {
  const rows = Array.isArray(local && local.rows) ? local.rows : [];
  const logins = decrypt ? await registryLogins({ query, packageId, serverId, decrypt }) : new Map();
  const registryClient = client || createRegistryClient();
  const budget = createRegistryBudget({ query, execute, now: () => now });

  const normal = rows.filter(r => r.type === 'normal');
  const lookup = normal.filter(r => r.local_digest && !tagMoved(r) && !isLoopbackRegistry(parseImageRef(r.image).registry));
  const refs = new Map();
  const registries = new Map();
  for (const row of lookup) {
    const parsed = parseImageRef(row.image);
    const cacheRef = `${parsed.repository}:${parsed.tag}`;
    const key = `${parsed.registry}|${cacheRef}`;
    if (!refs.has(key)) refs.set(key, { key, ref: cacheRef, registry: parsed.registry, repository: parsed.repository, tag: parsed.tag });
    if (!registries.has(parsed.registry)) {
      const login = logins.get(parsed.registry) || null;
      const loginId = login ? login.id : 'anonymous';
      const reserved = await budget.reserve(parsed.registry, loginId, maxPerRun, { requireReported: parsed.registry !== DOCKER_HUB });
      registries.set(parsed.registry, {
        registry: parsed.registry, login, loginId, reserved, left: reserved.allowance, used: 0, headers: null,
        backoff: !!reserved.backoff, backoffUntil: reserved.backoffUntil || 0,
      });
    }
  }

  const fresh = new Map();
  const lastKnown = new Map();
  for (const [registry, state] of registries) {
    for (const row of await budget.cached(registry, now - Math.max(0, Number(cacheSec) || 0))) {
      fresh.set(`${registry}|${row.ref}`, row);
    }
    for (const row of await budget.cached(registry, 0)) {
      lastKnown.set(`${registry}|${row.ref}`, row);
    }
    state.left = state.reserved.allowance;
  }

  const tasks = [];
  for (const item of refs.values()) {
    const state = registries.get(item.registry);
    if (fresh.has(item.key)) {
      item.result = { kind: 'cached', digest: fresh.get(item.key).digest, checkedAt: fresh.get(item.key).checkedAt };
      continue;
    }
    if (state.backoff) {
      item.result = { kind: 'skipped', reason: 'backoff', backoffUntil: state.backoffUntil };
      continue;
    }
    if (state.left <= 0) {
      item.result = { kind: 'skipped', reason: state.reserved.cap == null ? 'per-run' : 'budget' };
      continue;
    }
    state.left -= 1;
    tasks.push(item);
  }

  let rateLimited = false;
  let rateLimitedAt = '';
  const newDigests = [];
  await mapLimit(tasks, concurrency, async (item) => {
    const state = registries.get(item.registry);
    if (state.backoff) {
      item.result = { kind: 'skipped', reason: 'backoff', backoffUntil: state.backoffUntil };
      return;
    }
    // A header seen during this run can lower the share below the reservation (a registry other than Docker Hub).
    const liveLimit = state.headers && Number(state.headers.limit) > 0 ? Number(state.headers.limit) : null;
    const liveCap = liveLimit == null ? null : Math.floor(liveLimit / 3);
    if (liveCap != null && state.used >= liveCap) {
      item.result = { kind: 'skipped', reason: 'budget' };
      return;
    }
    state.used += 1;
    const result = await registryClient.headManifest({
      registry: item.registry, repository: item.repository, tag: item.tag, login: state.login,
    });
    item.result = result;
    if (result.rateLimit) state.headers = result.rateLimit;
    if (result.kind === 'rate_limited') {
      rateLimited = true;
      state.backoff = true;
      state.backoffUntil = now + RATE_LIMIT_BACKOFF_SEC;
      if (!rateLimitedAt) rateLimitedAt = isoAt(now);
    }
    if (result.kind === 'ok') {
      const row = { registry: item.registry, ref: item.ref, digest: result.digest, checkedAt: now };
      newDigests.push(row);
      fresh.set(item.key, row);
      lastKnown.set(item.key, row);
    }
  });

  let skipped = 0;
  for (const item of refs.values()) {
    if (item.result.kind !== 'skipped') continue;
    skipped += 1;
    // Beyond the per-run maximum is not a rate limit; a budget share or a backoff is.
    if (item.result.reason === 'per-run') continue;
    rateLimited = true;
    if (!rateLimitedAt) rateLimitedAt = isoAt(now);
  }

  for (const state of registries.values()) {
    await budget.record({
      registry: state.registry,
      login: state.loginId,
      reserved: state.reserved.reserved,
      used: state.used,
      limit: state.headers ? state.headers.limit : null,
      windowSec: state.headers ? state.headers.windowSec : null,
      remaining: state.headers ? state.headers.remaining : null,
      backoffUntil: state.backoff ? state.backoffUntil : null,
    });
  }
  if (newDigests.length) await budget.storeDigests(newDigests);

  const outRows = rows.map((row) => {
    const imageId = String(row.image_id || '');
    const moved = tagMoved(row);
    const isImageId = row.type === 'imageid';
    const parsed = isImageId ? { registry: DOCKER_HUB, repository: '', tag: '' } : parseImageRef(row.image);
    const registry = parsed.registry;
    const cacheRef = `${parsed.repository}:${parsed.tag}`;
    const key = `${registry}|${cacheRef}`;
    const login = logins.get(registry);
    let localDigest = String(row.local_digest || '');
    let remoteDigest = '';
    let updateAvailable = null;
    let update = '';
    let note = String(row.note || '');

    if (moved) {
      updateAvailable = true;
      update = 'available';
      note = NOTE.tagMoved;
    } else if (row.type === 'normal' && isLoopbackRegistry(registry)) {
      note = NOTE.localRegistry;
    } else if (row.type === 'normal' && localDigest) {
      const item = refs.get(key);
      const result = item ? item.result : { kind: 'local_registry' };
      if (result.kind === 'cached' || result.kind === 'ok') {
        remoteDigest = result.digest;
        note = '';
      } else if (result.kind === 'skipped') {
        const known = lastKnown.get(key);
        if (known) remoteDigest = known.digest;
        const last = known ? ` (last checked ${isoAt(known.checkedAt)})` : '';
        if (result.reason === 'backoff') {
          note = `rate limited by ${registry}${result.backoffUntil ? ` (retry after ${isoAt(result.backoffUntil)})` : ''}`;
        } else if (result.reason === 'per-run') {
          note = `not checked: per-run limit of ${maxPerRun} lookups${last}`;
        } else {
          const label = registry === DOCKER_HUB ? 'Docker Hub' : registry;
          note = `not checked: keeping under ${label} rate limit${last}`;
        }
      } else {
        note = noteForResult(result, { login, maybe: Number(row.maybe) === 1, registry });
        if (note === NOTE.builtLocally) localDigest = '';
      }
      if (remoteDigest) {
        const same = remoteDigest === localDigest;
        updateAvailable = !same;
        update = same ? 'up to date' : 'available';
      }
    } else if (isImageId) {
      note = NOTE.imageId;
    } else if (!note) {
      note = 'no local digest';
    }

    return {
      container: row.container,
      stack: row.stack,
      service: row.service,
      image: row.image,
      image_id: imageId,
      local_digest: localDigest,
      remote_digest: remoteDigest,
      update_available: updateAvailable,
      update,
      note,
      registry,
      login: login ? login.id : 'anonymous',
    };
  });

  const available = outRows.filter(r => r.update_available === true).length;
  const unknown = outRows.filter(r => r.update_available === null).length;
  const checked = outRows.filter(r => r.remote_digest !== '').length;
  const dockerImages = Number(local && local.docker_images) > 0
    ? Number(local.docker_images)
    : normal.filter(r => registryOfImage(r.image) === DOCKER_HUB).length;
  const needsLogin = dockerImages > 0 && !logins.has(DOCKER_HUB);

  return {
    rows: outRows,
    summary: {
      available,
      total: outRows.length,
      checked,
      unknown,
      needs_login: needsLogin,
      rate_limited: rateLimited,
      rate_limited_at: rateLimitedAt,
      skipped,
    },
  };
}

/** The test reference for a login: library/busybox on Docker Hub, the entry's own registry otherwise. */
function testImageFor(registry, image) {
  const reg = normalizeRegistry(registry);
  const value = String(image == null ? '' : image).trim();
  if (value && value !== 'auto') {
    const parsed = parseImageRef(value);
    return parsed.registry === reg ? parsed : { registry: reg, repository: parsed.repository, tag: parsed.tag };
  }
  if (reg === DOCKER_HUB) return { registry: DOCKER_HUB, repository: 'library/busybox', tag: 'latest' };
  if (reg === 'ghcr.io') return { registry: 'ghcr.io', repository: 'renovatebot/renovate', tag: 'latest' };
  return { registry: reg, repository: 'library/busybox', tag: 'latest' };
}

/**
 * One token exchange and one manifest HEAD for a Registry login, inside Bosun.
 * @param {{ registry: string, login?: { id?: string, username?: string, token?: string } | null, image?: string, client?: { headManifest: Function } }} opts
 */
async function testRegistryLogin({ registry, login = null, image = undefined, client = undefined }) {
  const parsed = testImageFor(registry, image);
  const result = await client.headManifest({
    registry: parsed.registry, repository: parsed.repository, tag: parsed.tag, login,
  });
  const label = `${parsed.registry === DOCKER_HUB ? '' : `${parsed.registry}/`}${parsed.repository}:${parsed.tag}`;
  if (result.kind === 'ok') return { ok: true, kind: 'ok', message: `login works: ${label}` };
  if (result.kind === 'login_rejected') return { ok: false, kind: 'rejected', message: 'rejected (check the username/token)' };
  if (result.kind === 'rate_limited') return { ok: false, kind: 'rate_limited', message: 'rate limited (the token was accepted, but this network is over the registry limit)' };
  if (result.kind === 'not_found') return { ok: false, kind: 'not_found', message: `could not verify the login: ${label} was not found` };
  const why = result.kind === 'unreachable' ? 'registry unreachable' : result.kind === 'timeout' ? 'registry lookup timed out' : 'the registry answered an error';
  return { ok: false, kind: result.kind, message: `could not verify the login: ${why}` };
}

module.exports = {
  LOCAL_MARKER,
  NOTE,
  parseLocalImageRows,
  registryEntries,
  loginForRegistry,
  registryLogins,
  registryLoginById,
  checkRegistryImages,
  testImageFor,
  testRegistryLogin,
};
