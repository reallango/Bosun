'use strict';

/**
 * The PlatformAdapter registry. Every OS-specific branch in core asks this for the adapter of a server's
 * `platform` instead of comparing the string itself.
 */

const { NO_SUDO_MARKER, adaptersById, clearAdapterCache } = require('./adapter');

/** A `servers.platform` value that does not name an installed OS package. */
class UnknownPlatformError extends Error {
  constructor(id) {
    super(`Unknown platform "${id}": install its OS package`);
    this.name = 'UnknownPlatformError';
    this.code = 'UNKNOWN_PLATFORM';
    this.status = 409;
    this.platform = id;
  }
}

/** The id a value names; null, undefined and '' mean the default `linux`. */
function platformId(platform) {
  return platform === null || platform === undefined || platform === '' ? 'linux' : String(platform);
}

/**
 * The adapter for a `servers.platform` value, or null when the id names no installed OS package.
 * `null`/`undefined`/`''` mean the default `linux`.
 * @param {string | null | undefined} platform
 * @returns {object | null} a PlatformAdapter (see adapter.d.ts) or null
 */
function findAdapter(platform) {
  return adaptersById().get(platformId(platform)) || null;
}

/** Whether a value names an installed OS package (`null`/`undefined`/`''` mean `linux`). */
function hasAdapter(platform) {
  return findAdapter(platform) !== null;
}

/**
 * The adapter for a `servers.platform` value. Throws UnknownPlatformError for a non-empty id that is not
 * registered; `null`/`undefined`/`''` still return the Linux adapter.
 * @param {string | null | undefined} platform
 * @returns {object} a PlatformAdapter (see adapter.d.ts)
 */
function getAdapter(platform) {
  const adapter = findAdapter(platform);
  if (!adapter) throw new UnknownPlatformError(platformId(platform));
  return adapter;
}

/** Every installed adapter, in id order. */
function listAdapters() {
  return Array.from(adaptersById().values());
}

module.exports = {
  NO_SUDO_MARKER, UnknownPlatformError, findAdapter, hasAdapter, getAdapter, listAdapters, clearAdapterCache,
};
