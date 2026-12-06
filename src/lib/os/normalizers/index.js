'use strict';

/**
 * The named normalizers an OS package may use (see docs/plans/os-packages.md, section 2.4).
 *
 * Packages ship no JavaScript: they print probe output under `@@BOSUN <name>` markers, and core turns that text
 * into the snapshot shape the store expects. `canonical` is open to any package; `linux-proc` and `windows-cim`
 * are the existing parsers and may only be named by a bundled first-party package (enforced by the manifest
 * validator).
 *
 * Each normalizer exports `{ name, splitSections, buildSnapshot }`, the same two functions the collectors had.
 */

const linuxProc = require('./linux-proc');
const windowsCim = require('./windows-cim');
const canonical = require('./canonical');

const NORMALIZERS = Object.freeze({
  canonical,
  'linux-proc': linuxProc,
  'windows-cim': windowsCim,
});

const NORMALIZER_NAMES = Object.freeze(Object.keys(NORMALIZERS));

/** Normalizers only a bundled first-party package may name. */
const FIRST_PARTY_NORMALIZERS = Object.freeze(['linux-proc', 'windows-cim']);

class UnknownNormalizerError extends Error {
  constructor(name) {
    super(`Unknown collector normalizer "${name}" (known: ${NORMALIZER_NAMES.join(', ')})`);
    this.name = 'UnknownNormalizerError';
    this.normalizer = name;
  }
}

/**
 * The normalizer for a name.
 * @param {string} name
 * @returns {{ name: string, splitSections: Function, buildSnapshot: Function }}
 */
function getNormalizer(name) {
  const normalizer = NORMALIZERS[name];
  if (!normalizer) throw new UnknownNormalizerError(name);
  return normalizer;
}

/** Whether a value names a known normalizer. */
function isKnownNormalizer(name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(NORMALIZERS, name);
}

module.exports = {
  NORMALIZERS, NORMALIZER_NAMES, FIRST_PARTY_NORMALIZERS, UnknownNormalizerError, getNormalizer, isKnownNormalizer,
};
