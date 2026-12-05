'use strict';

/**
 * What an OS package may name depending on where it came from.
 *
 * A bundled package (the Linux and Windows copies in the image) may use the core parsers `linux-proc` and
 * `windows-cim`. A package an admin imports (a zip upload) may only use `canonical`: the script prints the
 * canonical section shapes itself and no first-party parser is applied on its behalf.
 *
 * This is the marked extension point for source-dependent manifest rules. Phase 4 adds `collector.normalizer`;
 * until then the field is only checked when a manifest already carries it, so this module changes nothing for the
 * packages that ship today.
 */

/** The normalizers the bundled first-party packages may name. */
const BUNDLED_NORMALIZERS = ['canonical', 'linux-proc', 'windows-cim'];

/** The normalizers a third-party package may name. */
const THIRD_PARTY_NORMALIZERS = ['canonical'];

/**
 * Why a manifest may not use its normalizer for this source, or null. `source` is the stored package source
 * (`bundled`, `upload`, `github`) or undefined when the caller does not know it (then nothing is checked).
 * @param {Record<string, unknown>} raw
 * @param {string | undefined} source
 * @returns {string | null}
 */
function manifestSourceProblem(raw, source) {
  if (!source) return null;
  const collector = raw && typeof raw === 'object' ? raw.collector : undefined;
  if (!collector || typeof collector !== 'object') return null;
  const normalizer = collector.normalizer;
  if (normalizer === undefined || normalizer === null) return null;
  if (typeof normalizer !== 'string' || !normalizer.trim()) return 'collector.normalizer must be a non-empty string';
  if (source === 'bundled') {
    return BUNDLED_NORMALIZERS.includes(normalizer) ? null : `unknown normalizer "${normalizer}"`;
  }
  if (!THIRD_PARTY_NORMALIZERS.includes(normalizer)) {
    return `a third-party OS package may only use the "canonical" normalizer (got "${normalizer}")`;
  }
  return null;
}

module.exports = { BUNDLED_NORMALIZERS, THIRD_PARTY_NORMALIZERS, manifestSourceProblem };
