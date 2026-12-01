'use strict';

/**
 * The Docker Hub request budget shared by every server and every node of the cluster, and the digest cache that lets a
 * reference looked up on one host answer for another within the dataset's cache time.
 *
 * Docker Hub limits anonymous requests per public IP. A homelab usually shares one IP, so the counter lives in rqlite
 * (not in a process) and the budget is one third of the limit Docker Hub reports. This module is plain CommonJS because
 * poller.js loads it with node; the Next.js runtime imports the same file.
 */

const DOCKER_HUB = 'docker.io';
/** Used until a rate-limit header is seen. Docker Hub's anonymous window is 6 h. */
const DEFAULT_LIMIT = 100;
const DEFAULT_WINDOW_SEC = 21600;
/** One third of the limit is ours; the rest is left for pulls and other machines. */
const SHARE = 1 / 3;
/** Never ask for more than this in one run, however much of the share is free. */
const MAX_PER_RUN = 20;
/** Keep at most this many cached references for one dataset run. */
const MAX_CACHE_ROWS = 500;
/** A registry that answered 429 is left alone for this long before another check asks it again. */
const RATE_LIMIT_BACKOFF_SEC = 15 * 60;

function normalizeRegistry(raw) {
  let host = String(raw == null ? '' : raw).trim().toLowerCase();
  host = host.replace(/^https?:\/\//, '');
  host = host.split('/')[0].replace(/\/+$/, '');
  if (host === 'index.docker.io' || host === 'registry-1.docker.io' || host === 'registry.hub.docker.com') return DOCKER_HUB;
  return host;
}

/** The registry host of an image reference; Docker Hub short names (`busybox`, `library/busybox`) mean docker.io. */
function registryOfImage(ref) {
  let r = String(ref == null ? '' : ref).trim();
  if (!r) return null;
  r = r.replace(/^https?:\/\//i, '').split('@')[0];
  const slash = r.indexOf('/');
  const first = slash === -1 ? '' : r.slice(0, slash);
  if (first && (first.includes('.') || first.includes(':') || first.toLowerCase() === 'localhost')) {
    return normalizeRegistry(first);
  }
  return DOCKER_HUB;
}

/** `100;w=21600` -> `{ limit: 100, windowSec: 21600 }`; null when the header is not a rate limit. */
function parseLimitHeader(value) {
  const m = /^(\d+)(?:\s*;\s*w=(\d+))?/.exec(String(value == null ? '' : value).trim());
  if (!m) return null;
  const limit = Number(m[1]);
  const windowSec = m[2] ? Number(m[2]) : 0;
  return limit > 0 ? { limit, windowSec: windowSec > 0 ? windowSec : 0 } : null;
}

/** `87;w=21600` -> `{ remaining: 87, windowSec: 21600 }`; null when the header is not a rate limit. */
function parseRemainingHeader(value) {
  const m = /^(\d+)(?:\s*;\s*w=(\d+))?/.exec(String(value == null ? '' : value).trim());
  if (!m) return null;
  const remaining = Number(m[1]);
  const windowSec = m[2] ? Number(m[2]) : 0;
  return { remaining, windowSec: windowSec > 0 ? windowSec : 0 };
}

/**
 * How many lookups a run may make, from the stored row (or the defaults). A row whose window has passed starts again.
 * `remaining` below two thirds of the limit means someone else is using the share, so nothing is allowed until it frees.
 *
 * With `requireReported`, a row only has a limit when a registry reported `ratelimit-*` headers (`limit_reported`);
 * until then there is no cap and a run may use its own `maxPerRun`. Docker Hub always uses the default until then.
 * A future `backoff_until` blocks the row after a 429.
 */
function allowanceFor(row, nowSec, maxPerRun = MAX_PER_RUN, options = {}) {
  const requireReported = options.requireReported === true;
  const defaultLimit = Number(options.defaultLimit) > 0 ? Number(options.defaultLimit) : DEFAULT_LIMIT;
  const defaultWindowSec = Number(options.defaultWindowSec) > 0 ? Number(options.defaultWindowSec) : DEFAULT_WINDOW_SEC;
  const reported = !!row && Number(row.limit_reported) === 1;
  const limit = reported || !requireReported
    ? (row && Number(row.limit_count) > 0 ? Number(row.limit_count) : defaultLimit)
    : null;
  const windowSec = row && Number(row.window_sec) > 0 ? Number(row.window_sec) : defaultWindowSec;
  const windowStart = row && Number(row.window_start) > 0 ? Number(row.window_start) : nowSec;
  const backoffUntil = row ? Math.max(0, Number(row.backoff_until) || 0) : 0;
  const expired = nowSec >= windowStart + windowSec;
  const spent = expired ? 0 : Math.max(0, Number(row && row.spent) || 0);
  const reserved = expired ? 0 : Math.max(0, Number(row && row.reserved) || 0);
  const remaining = expired || row == null || row.remaining == null ? null : Number(row.remaining);
  const cap = limit == null ? null : Math.floor(limit * SHARE);
  const available = cap == null ? maxPerRun : Math.max(0, cap - spent - reserved);
  const others = cap != null && remaining != null && remaining < Math.floor(limit * (1 - SHARE));
  const backoff = backoffUntil > nowSec;
  return {
    allowance: backoff || others ? 0 : Math.min(available, maxPerRun),
    limit,
    windowSec,
    windowStart: expired ? nowSec : windowStart,
    spent,
    reserved,
    remaining,
    expired,
    cap,
    others,
    backoff,
    backoffUntil,
    reported,
  };
}

function createRegistryBudget({ query, execute, now = () => Math.floor(Date.now() / 1000) }) {
  async function readRow(registry, login) {
    const r = await query('SELECT window_start, window_sec, limit_count, remaining, spent, reserved, limit_reported, backoff_until FROM registry_budget WHERE registry = ? AND login = ?', [registry, login]);
    if (!r.values || !r.values.length) return null;
    const [windowStart, windowSec, limitCount, remaining, spent, reserved, limitReported, backoffUntil] = r.values[0];
    return {
      window_start: Number(windowStart),
      window_sec: Number(windowSec),
      limit_count: Number(limitCount),
      remaining: remaining == null ? null : Number(remaining),
      spent: Number(spent),
      reserved: Number(reserved),
      limit_reported: Number(limitReported) || 0,
      backoff_until: Number(backoffUntil) || 0,
    };
  }

  async function ensureRow(registry, login, limitCount) {
    const at = now();
    await execute(
      `INSERT OR IGNORE INTO registry_budget (registry, login, window_start, window_sec, limit_count, remaining, spent, reserved, limit_reported, backoff_until, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, 0, 0, 0, 0, ?)`,
      [registry, login, at, DEFAULT_WINDOW_SEC, Number(limitCount) || 0, at],
    );
  }

  /** Reserve an allowance for one run. The reservation is atomic, so two nodes cannot spend the same share. */
  async function reserve(registry, login, maxPerRun = MAX_PER_RUN, options = {}) {
    const requireReported = options.requireReported == null
      ? normalizeRegistry(registry) !== DOCKER_HUB
      : options.requireReported === true;
    await ensureRow(registry, login, requireReported ? 0 : DEFAULT_LIMIT);
    let row = await readRow(registry, login);
    const at = now();
    if (row && at >= row.window_start + row.window_sec) {
      await execute(
        'UPDATE registry_budget SET window_start = ?, spent = 0, reserved = 0, remaining = NULL, updated_at = ? WHERE registry = ? AND login = ? AND window_start = ?',
        [at, at, registry, login, row.window_start],
      );
      row = await readRow(registry, login);
    }
    const info = allowanceFor(row, at, maxPerRun, { requireReported });
    if (info.allowance <= 0) return { ...info, registry, login, reserved: 0, allowance: 0 };
    const r = info.cap == null
      ? await execute(
        'UPDATE registry_budget SET reserved = reserved + ?, updated_at = ? WHERE registry = ? AND login = ?',
        [info.allowance, at, registry, login],
      )
      : await execute(
        'UPDATE registry_budget SET reserved = reserved + ?, updated_at = ? WHERE registry = ? AND login = ? AND spent + reserved + ? <= ?',
        [info.allowance, at, registry, login, info.allowance, info.cap],
      );
    const changed = r && r.rows_affected != null ? Number(r.rows_affected) : 1;
    return { ...info, registry, login, reserved: changed > 0 ? info.allowance : 0, allowance: changed > 0 ? info.allowance : 0 };
  }

  /** Record what a run actually used and any headers it read; release the unused part of its reservation. */
  async function record({ registry, login, reserved, used, limit, windowSec, remaining, backoffUntil = null }) {
    const at = now();
    const spend = Math.max(0, Number(used) || 0);
    const release = Math.max(0, Number(reserved) || 0);
    const lim = Number(limit) > 0 ? Number(limit) : null;
    const win = Number(windowSec) > 0 ? Number(windowSec) : null;
    const rem = remaining == null || remaining === '' ? null : Math.max(0, Number(remaining));
    const back = Number(backoffUntil) > 0 ? Number(backoffUntil) : 0;
    await execute(
      `UPDATE registry_budget SET
         reserved = MAX(0, reserved - ?),
         spent = spent + ?,
         limit_count = COALESCE(?, limit_count),
         window_sec = COALESCE(?, window_sec),
         remaining = COALESCE(?, remaining),
         limit_reported = CASE WHEN ? IS NOT NULL THEN 1 ELSE limit_reported END,
         backoff_until = MAX(backoff_until, ?),
         updated_at = ?
       WHERE registry = ? AND login = ?`,
      [release, spend, lim, win, rem, lim, back, at, registry, login],
    );
  }

  async function cached(registry, sinceSec) {
    const r = await query(
      'SELECT ref, digest, checked_at FROM registry_digests WHERE registry = ? AND checked_at >= ? ORDER BY checked_at DESC LIMIT ?',
      [registry, Math.floor(sinceSec), MAX_CACHE_ROWS],
    );
    return (r.values || []).map(([ref, digest, checkedAt]) => ({ ref: String(ref), digest: String(digest), checkedAt: Number(checkedAt) }));
  }

  async function storeDigests(rows) {
    for (const row of rows) {
      await execute(
        `INSERT INTO registry_digests (registry, ref, digest, checked_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(registry, ref) DO UPDATE SET digest = excluded.digest, checked_at = excluded.checked_at`,
        [row.registry, row.ref, row.digest, row.checkedAt],
      );
    }
  }

  /** Forget every digest of a registry: a changed login must not be answered from a check the old one made. */
  async function clearDigests(registry) {
    await execute('DELETE FROM registry_digests WHERE registry = ?', [normalizeRegistry(registry)]);
  }

  /** The stored budget of every registry and login, for the read-only view and for tests. */
  async function status() {
    const at = now();
    const r = await query(
      'SELECT registry, login, window_start, window_sec, limit_count, remaining, spent, reserved, updated_at, limit_reported, backoff_until FROM registry_budget ORDER BY registry, login',
      [],
    );
    return (r.values || []).map(([registry, login, windowStart, windowSec, limitCount, remaining, spent, reserved, updatedAt, limitReported, backoffUntil]) => {
      const reg = String(registry);
      const window = Number(windowSec) > 0 ? Number(windowSec) : DEFAULT_WINDOW_SEC;
      const start = Number(windowStart);
      const idle = at >= start + window;
      const reported = Number(limitReported) === 1;
      // Docker Hub always has the default limit; another registry only has one once it reported headers.
      const limit = reg === DOCKER_HUB || reported
        ? (Number(limitCount) > 0 ? Number(limitCount) : DEFAULT_LIMIT)
        : null;
      const backoff = Number(backoffUntil) > at;
      return {
        registry: reg,
        login: String(login),
        used: idle ? 0 : Math.max(0, Number(spent) || 0),
        reserved: idle ? 0 : Math.max(0, Number(reserved) || 0),
        cap: limit == null ? null : Math.floor(limit * SHARE),
        limit,
        noLimit: limit == null,
        remaining: idle || remaining == null ? null : Number(remaining),
        windowStart: start,
        windowSec: window,
        resetsAt: start + window,
        idle,
        backoff,
        backoffUntil: backoff ? Number(backoffUntil) : 0,
        reported,
        updatedAt: Number(updatedAt),
      };
    });
  }

  /** Forget the budget rows of a credential that no longer exists (its login id). */
  async function deleteLogin(login) {
    await execute('DELETE FROM registry_budget WHERE login = ?', [String(login)]);
  }

  return { reserve, record, cached, storeDigests, clearDigests, status, deleteLogin };
}

module.exports = {
  DOCKER_HUB,
  DEFAULT_LIMIT,
  DEFAULT_WINDOW_SEC,
  MAX_PER_RUN,
  MAX_CACHE_ROWS,
  RATE_LIMIT_BACKOFF_SEC,
  normalizeRegistry,
  registryOfImage,
  parseLimitHeader,
  parseRemainingHeader,
  allowanceFor,
  createRegistryBudget,
};
