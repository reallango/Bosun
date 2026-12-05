'use strict';

/**
 * The PlatformAdapter registry. Every OS-specific branch in core asks this for the adapter of a server's
 * `platform` instead of comparing the string itself.
 */

const { NO_SUDO_MARKER, adaptersById, clearAdapterCache } = require('./adapter');

/**
 * The adapter for a `servers.platform` value.
 *
 * Anything that is not exactly `'windows'` returns the Linux adapter. That is today's behaviour (the column is
 * `'linux' | 'windows'` and every other value is treated as Linux) and it is tested; phase 1 replaces this with a
 * real lookup once `servers.platform` is widened and the `os_packages` table exists.
 * @param {string | null | undefined} platform
 * @returns {object} a PlatformAdapter (see adapter.d.ts)
 */
function getAdapter(platform) {
  const id = platform === 'windows' ? 'windows' : 'linux';
  const adapter = adaptersById().get(id);
  if (!adapter) throw new Error(`OS package "${id}" is not installed`);
  return adapter;
}

/** Every installed adapter, in id order. */
function listAdapters() {
  return Array.from(adaptersById().values());
}

module.exports = { NO_SUDO_MARKER, getAdapter, listAdapters, clearAdapterCache };
