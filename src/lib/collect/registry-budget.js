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
 */
function allowanceFor(row, nowSec, maxPerRun = MAX_PER_RUN) {
  const limit = row && Number(row.limit_count) > 0 ? Number(row.limit_count) : DEFAULT_LIMIT;
  const windowSec = row && Number(row.window_sec) > 0 ? Number(row.window_sec) : DEFAULT_WINDOW_SEC;
  const windowStart = row && Number(row.window_start) > 0 ? Number(row.window_start) : nowSec;
  const expired = nowSec >= windowStart + windowSec;
  const spent = expired ? 0 : Math.max(0, Number(row && row.spent) || 0);
  const reserved = expired ? 0 : Math.max(0, Number(row && row.reserved) || 0);
  const remaining = expired || row == null || row.remaining == null ? null : Number(row.remaining);
  const cap = Math.floor(limit * SHARE);
  const available = Math.max(0, cap - spent - reserved);
  const others = remaining != null && remaining < Math.floor(limit * (1 - SHARE));
  return {
    allowance: others ? 0 : Math.min(available, maxPerRun),
    limit,
    windowSec,
    windowStart: expired ? nowSec : windowStart,
    spent,
    reserved,
    remaining,
    expired,
    cap,
    others,
  };
}

function createRegistryBudget({ query, execute, now = () => Math.floor(Date.now() / 1000) }) {
  async function readRow(registry, login) {
    const r = await query('SELECT window_start, window_sec, limit_count, remaining, spent, reserved FROM registry_budget WHERE registry = ? AND login = ?', [registry, login]);
    if (!r.values || !r.values.length) return null;
    const [windowStart, windowSec, limitCount, remaining, spent, reserved] = r.values[0];
    return { window_start: Number(windowStart), window_sec: Number(windowSec), limit_count: Number(limitCount), remaining: remaining == null ? null : Number(remaining), spent: Number(spent), reserved: Number(reserved) };
  }

  async function ensureRow(registry, login) {
    const at = now();
    await execute(
      `INSERT OR IGNORE INTO registry_budget (registry, login, window_start, window_sec, limit_count, remaining, spent, reserved, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, 0, 0, ?)`,
      [registry, login, at, DEFAULT_WINDOW_SEC, DEFAULT_LIMIT, at],
    );
  }

  /** Reserve an allowance for one run. The reservation is atomic, so two nodes cannot spend the same share. */
  async function reserve(registry, login, maxPerRun = MAX_PER_RUN) {
    await ensureRow(registry, login);
    let row = await readRow(registry, login);
    const at = now();
    if (row && at >= row.window_start + row.window_sec) {
      await execute(
        'UPDATE registry_budget SET window_start = ?, spent = 0, reserved = 0, remaining = NULL, updated_at = ? WHERE registry = ? AND login = ? AND window_start = ?',
        [at, at, registry, login, row.window_start],
      );
      row = await readRow(registry, login);
    }
    const info = allowanceFor(row, at, maxPerRun);
    if (info.allowance <= 0) return { ...info, registry, login, reserved: 0 };
    const r = await execute(
      'UPDATE registry_budget SET reserved = reserved + ?, updated_at = ? WHERE registry = ? AND login = ? AND spent + reserved + ? <= ?',
      [info.allowance, at, registry, login, info.allowance, info.cap],
    );
    const changed = r && r.rows_affected != null ? Number(r.rows_affected) : 1;
    return { ...info, registry, login, reserved: changed > 0 ? info.allowance : 0, allowance: changed > 0 ? info.allowance : 0 };
  }

  /** Record what a run actually used and any headers it read; release the unused part of its reservation. */
  async function record({ registry, login, reserved, used, limit, windowSec, remaining }) {
    const at = now();
    const spend = Math.max(0, Number(used) || 0);
    const release = Math.max(0, Number(reserved) || 0);
    const lim = Number(limit) > 0 ? Number(limit) : null;
    const win = Number(windowSec) > 0 ? Number(windowSec) : null;
    const rem = remaining == null || remaining === '' ? null : Math.max(0, Number(remaining));
    await execute(
      `UPDATE registry_budget SET
         reserved = MAX(0, reserved - ?),
         spent = spent + ?,
         limit_count = COALESCE(?, limit_count),
         window_sec = COALESCE(?, window_sec),
         remaining = COALESCE(?, remaining),
         updated_at = ?
       WHERE registry = ? AND login = ?`,
      [release, spend, lim, win, rem, at, registry, login],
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
    const r = await query(
      'SELECT registry, login, window_start, window_sec, limit_count, remaining, spent, reserved, updated_at FROM registry_budget ORDER BY registry, login',
      [],
    );
    return (r.values || []).map(([registry, login, windowStart, windowSec, limitCount, remaining, spent, reserved, updatedAt]) => {
      const limit = Number(limitCount) > 0 ? Number(limitCount) : DEFAULT_LIMIT;
      const window = Number(windowSec) > 0 ? Number(windowSec) : DEFAULT_WINDOW_SEC;
      return {
        registry: String(registry),
        login: String(login),
        used: Math.max(0, Number(spent) || 0),
        reserved: Math.max(0, Number(reserved) || 0),
        cap: Math.floor(limit * SHARE),
        limit,
        remaining: remaining == null ? null : Number(remaining),
        windowStart: Number(windowStart),
        windowSec: window,
        resetsAt: Number(windowStart) + window,
        updatedAt: Number(updatedAt),
      };
    });
  }

  return { reserve, record, cached, storeDigests, clearDigests, status };
}

module.exports = {
  DOCKER_HUB,
  DEFAULT_LIMIT,
  DEFAULT_WINDOW_SEC,
  MAX_PER_RUN,
  MAX_CACHE_ROWS,
  normalizeRegistry,
  registryOfImage,
  parseLimitHeader,
  parseRemainingHeader,
  allowanceFor,
  createRegistryBudget,
};
