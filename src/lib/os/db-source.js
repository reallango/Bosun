'use strict';

/**
 * The database source of the installed OS packages, for the runtime processes.
 *
 * `os_packages` is read through a query function the caller injects: the poller and ws-server pass their own
 * rqlite query wrapper, the web process passes the TypeScript client (see src/lib/os/web-source.ts). Nothing here
 * touches the database itself, so the poller and ws-server keep their single HTTP path.
 */

const { INSTALLED_SQL, refreshInstalled } = require('./loader');

/** The refresh interval the runtime processes use. */
const REFRESH_EVERY_MS = 30_000;

/**
 * Read `os_packages` through `queryFn` and make the rows the loader's source.
 * @param {(sql: string) => Promise<Array<Record<string, unknown>>>} queryFn
 * @returns {Promise<{ ok: boolean, count?: number, error?: string }>}
 */
function refreshInstalledFromDb(queryFn) {
  return refreshInstalled(queryFn);
}

/**
 * Refresh once now, then every 30 s. A failed refresh keeps the last known good set (see loader.js).
 * @param {(sql: string) => Promise<Array<Record<string, unknown>>>} queryFn
 * @param {number} [intervalMs]
 * @returns {() => void} a stop function (tests, shutdown)
 */
function startInstalledRefresh(queryFn, intervalMs = REFRESH_EVERY_MS) {
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    refreshInstalledFromDb(queryFn).catch(() => undefined);
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

module.exports = { INSTALLED_SQL, REFRESH_EVERY_MS, refreshInstalledFromDb, startInstalledRefresh };
