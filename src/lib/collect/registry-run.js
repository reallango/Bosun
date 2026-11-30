'use strict';

/**
 * The server side of a registry-budgeted run: pick the login that applies to each registry, reserve a share of the
 * Docker Hub limit in rqlite, hand the script the cached digests and its allowances, then record what it used.
 *
 * Plain CommonJS: poller.js runs it with node, the Next.js runtime imports the same file.
 */
const { DOCKER_HUB, MAX_PER_RUN, createRegistryBudget, normalizeRegistry } = require('./registry-budget');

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

/** The entry that applies to a registry: a server-specific one first, then the newest. */
function loginForRegistry(entries, registry) {
  const want = normalizeRegistry(registry);
  const matching = entries.filter(e => normalizeRegistry(e.fields.registry || DOCKER_HUB) === want);
  if (!matching.length) return null;
  matching.sort((a, b) => (b.servers.length ? 1 : 0) - (a.servers.length ? 1 : 0)
    || String(b.updatedAt).localeCompare(String(a.updatedAt))
    || a.id.localeCompare(b.id));
  return matching[0];
}

/**
 * The `BOSUN_CRED_REGISTRY_LIST` value for a state probe: one line per entry, the kind's field order
 * (registry, username, token), tab-separated. Secrets are decrypted only here, for the script.
 */
async function credentialList({ query, packageId, serverId, decrypt }) {
  const r = await query(
    'SELECT id, public_fields, secrets_enc, servers, updated_at FROM widget_credentials WHERE package_id = ? AND kind = ? ORDER BY updated_at DESC, id',
    [packageId, 'registry'],
  );
  const entries = (r.values || []).map(([id, fields, secrets, servers, updatedAt]) => ({
    id: String(id),
    fields: parseObject(fields),
    secrets: parseObject(secrets),
    servers: parseArray(servers).map(String),
    updatedAt: String(updatedAt || ''),
  })).filter(e => !e.servers.length || e.servers.includes(serverId));
  entries.sort((a, b) => (b.servers.length ? 1 : 0) - (a.servers.length ? 1 : 0)
    || String(b.updatedAt).localeCompare(String(a.updatedAt))
    || a.id.localeCompare(b.id));
  const lines = [];
  for (const e of entries) {
    const token = e.secrets.token ? String(decrypt(e.secrets.token)) : '';
    if (!token) continue;
    lines.push([normalizeRegistry(e.fields.registry || DOCKER_HUB), String(e.fields.username || ''), token].join('\t'));
  }
  return lines.join('\n');
}

/** The `REGISTRY_*` lines a budgeted script prints. */
function parseRegistryReports(stdout) {
  const usage = [];
  const headers = [];
  const digests = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === 'REGISTRY_USAGE' && parts.length >= 4) {
      const count = Number(parts[3]);
      if (Number.isFinite(count) && count >= 0) usage.push({ registry: parts[1], login: parts[2], count });
    } else if (parts[0] === 'REGISTRY_HEADER' && parts.length >= 5) {
      headers.push({
        registry: parts[1],
        login: parts[2],
        limit: Number(parts[3]) || null,
        windowSec: Number(parts[4]) || null,
        remaining: parts[5] === undefined ? null : Number(parts[5]),
      });
    } else if (parts[0] === 'REGISTRY_DIGEST' && parts.length >= 4) {
      digests.push({ registry: parts[1], ref: parts[2], digest: parts[3] });
    }
  }
  return { usage, headers, digests };
}

/**
 * Reserve the share of each registry this run may use and build the script parameters. `finish` records the usage and
 * the digests the script reported; it must be called even when the script fails, so the reservation is released.
 */
async function prepareRegistryRun({ query, execute, packageId, serverId, cacheSec, now = Math.floor(Date.now() / 1000), maxPerRun = MAX_PER_RUN }) {
  const entries = await registryEntries({ query, packageId, serverId });
  const budget = createRegistryBudget({ query, execute, now: () => now });
  const reservations = [];
  const registries = new Set([DOCKER_HUB]);
  const known = await query("SELECT DISTINCT registry FROM registry_budget WHERE registry != ? AND remaining IS NOT NULL", [DOCKER_HUB]).catch(() => ({ values: [] }));
  for (const row of known.values || []) registries.add(String(row[0]));
  for (const registry of registries) {
    const entry = loginForRegistry(entries, registry);
    const login = entry ? entry.id : 'anonymous';
    const reserved = await budget.reserve(registry, login, maxPerRun);
    reservations.push({ registry, login, ...reserved });
  }
  const budgetLines = reservations.map(r => [r.registry, r.login, r.allowance].join('\t')).join('\n');
  const cacheLines = [];
  for (const registry of registries) {
    for (const row of await budget.cached(registry, now - Math.max(0, Number(cacheSec) || 0))) {
      cacheLines.push([registry, row.ref, row.digest, new Date(row.checkedAt * 1000).toISOString()].join('\t'));
    }
  }
  const params = {
    registry_budget: budgetLines,
    registry_cache: cacheLines.join('\n'),
    registry_now: now,
    registry_ttl: Math.max(0, Number(cacheSec) || 0),
    registry_probe: true,
  };
  async function finish(stdout) {
    const reports = parseRegistryReports(stdout);
    for (const r of reservations) {
      const used = reports.usage.filter(u => u.registry === r.registry && u.login === r.login).reduce((n, u) => n + u.count, 0);
      const header = [...reports.headers].reverse().find(h => h.registry === r.registry && h.login === r.login);
      await budget.record({
        registry: r.registry,
        login: r.login,
        reserved: r.reserved,
        used,
        limit: header ? header.limit : null,
        windowSec: header ? header.windowSec : null,
        remaining: header ? header.remaining : null,
      });
    }
    const digests = reports.digests.map(d => ({ ...d, registry: normalizeRegistry(d.registry), checkedAt: now }));
    if (digests.length) await budget.storeDigests(digests);
    return { usage: reports.usage, headers: reports.headers, digests };
  }
  return { params, reservations, finish };
}

module.exports = {
  registryEntries,
  loginForRegistry,
  credentialList,
  parseRegistryReports,
  prepareRegistryRun,
};
