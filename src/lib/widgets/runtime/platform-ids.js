'use strict';

/**
 * Platform ids in the widget runtime, resolved through the OS package registry: the id syntax, the file extension a
 * script must have for the platform's transport family, and the quoting dialect. Plain CommonJS so the poller and
 * ws-server can load it too.
 *
 * The registry is required lazily: adapter.js loads the quoting helpers from script-run.js, so a top-level require
 * here would close the cycle too early.
 */

/** The same id rules as an OS package (src/lib/os/loader.js OS_ID_RE). */
const PLATFORM_ID_RE = /^[a-z][a-z0-9_]{1,39}$/;

/** Whether a value is a well-formed platform id. */
function isPlatformId(value) {
  return typeof value === 'string' && PLATFORM_ID_RE.test(value);
}

/** The transport family of an installed OS package, or null for an id with no package. */
function familyOf(platform) {
  const { findAdapter } = require('../../os/registry');
  const adapter = findAdapter(platform);
  return adapter ? adapter.family : null;
}

/** The script extension a platform needs ('.sh' for posix, '.ps1' for powershell), or null when it is not installed. */
function scriptExtensionFor(platform) {
  const family = familyOf(platform);
  if (family === 'posix') return '.sh';
  if (family === 'powershell') return '.ps1';
  return null;
}

/** The quoting dialect of a platform: powershell only for the powershell family, posix otherwise (and for unknown ids). */
function quotingDialect(platform) {
  return familyOf(platform) === 'powershell' ? 'powershell' : 'posix';
}

module.exports = { PLATFORM_ID_RE, isPlatformId, familyOf, scriptExtensionFor, quotingDialect };
