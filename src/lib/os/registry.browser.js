'use strict';

/**
 * Browser stand-in for registry.js (see the alias in next.config.mjs). The real registry loads the OS packages from
 * disk (fs) and every adapter, which the browser neither can nor needs to do: only server-side validation resolves a
 * platform to its transport family. The shared widget-spec module imports platform-ids.js, which reaches the registry
 * lazily, so without this stub the client bundle would try to include loader.js.
 */
function findAdapter() {
  return null;
}

module.exports = { findAdapter };
