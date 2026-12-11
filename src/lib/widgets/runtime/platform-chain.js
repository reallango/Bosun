'use strict';

/**
 * The chain a platform id resolves through when a widget spec picks a file or a command: `[id]`, or `[id, parent]`
 * when the OS package `id` extends another (`"extends": "linux"`). A widget package keeps naming `files.linux`, and an
 * Unraid host receives that file through the chain instead of every widget duplicating it.
 *
 * The parents come from the loaded OS packages (the adapter registry registers them). The browser never registers
 * any, so a client bundle sees `[id]`, which is all it needs for the linux/windows support columns. Plain CommonJS
 * so the poller and ws-server can load it.
 */

/** @type {Map<string, string>} */
let parents = new Map();

/**
 * Replace the parent map. Called by the adapter registry whenever the loaded packages are rebuilt.
 * @param {Record<string, string> | Map<string, string> | null | undefined} next
 */
function setPlatformParents(next) {
  if (next instanceof Map) {
    parents = new Map(next);
    return;
  }
  parents = new Map(Object.entries(next || {}));
}

/** The chain for a platform id. An empty/null value means the default `linux`. */
function platformChain(id) {
  const first = id === null || id === undefined || id === '' ? 'linux' : String(id);
  const parent = parents.get(first);
  return parent && parent !== first ? [first, parent] : [first];
}

/** The parent of a platform id, or null. */
function platformParent(id) {
  const first = id === null || id === undefined || id === '' ? 'linux' : String(id);
  return parents.get(first) || null;
}

module.exports = { platformChain, platformParent, setPlatformParents };
