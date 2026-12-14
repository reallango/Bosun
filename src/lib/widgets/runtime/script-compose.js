'use strict';

/**
 * Shared fragments of a package's host scripts (spec `scripts.<id>.include`, widget API level 19).
 *
 * A script may name package files that are prepended to its text before it is sent to a host, so a block such as the
 * Docker package's registry login lives in one file instead of a copy in every script. Fragments are inserted in the
 * order they are listed, right after the shebang (or the first comment line when there is none), and are never nested.
 */

const { platformChain } = require('./platform-chain');

/** The most files one platform of one script may include. */
const MAX_INCLUDES = 8;

/**
 * The files a script includes on a platform id, in order. An OS package that extends another resolves through that
 * chain; the first id with an `include` entry wins (an explicit empty list disables the parent's fragments).
 * @param {{ include?: Record<string, string[]> }} script
 * @param {string} platform
 * @returns {string[]}
 */
function includePathsFor(script, platform) {
  const inc = script && script.include;
  if (!inc || typeof inc !== 'object') return [];
  for (const id of platformChain(platform)) {
    const list = inc[id];
    if (Array.isArray(list)) return list.filter((p) => typeof p === 'string');
  }
  return [];
}

/** Where the fragments go: after the shebang, else after the first comment line, else at the start. */
function insertionPoint(text) {
  const nl = text.indexOf('\n');
  const first = nl === -1 ? text : text.slice(0, nl);
  if (first.startsWith('#!') || first.startsWith('#')) return nl === -1 ? text.length : nl + 1;
  return 0;
}

/**
 * The script text with its included fragments prepended, in order.
 * @param {string} text the script file's text
 * @param {string[]} fragments the included files' text, in order
 * @returns {string}
 */
function composeScript(text, fragments) {
  const parts = (fragments || [])
    .filter((f) => typeof f === 'string' && f.length > 0)
    .map((f) => (f.endsWith('\n') ? f : `${f}\n`));
  if (!parts.length) return text;
  const at = insertionPoint(text);
  return `${text.slice(0, at)}${parts.join('')}${text.slice(at)}`;
}

module.exports = { MAX_INCLUDES, includePathsFor, composeScript };
