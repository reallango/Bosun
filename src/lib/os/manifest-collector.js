'use strict';

/**
 * Validation of an OS package's `collector` section (phase 4).
 *
 * Kept apart from loader.js so the rules for probes and normalizers can be unit-tested and so a package imported
 * later (phase 2) is held to the same rules as a bundled one. `ctx.source` says where the manifest came from;
 * a missing `ctx` means a bundled package, which is also how the phase-1 loader calls it today.
 *
 * Only a bundled first-party package may name `linux-proc` or `windows-cim`: those normalizers are the legacy
 * parsers core keeps as a documented exception (plan section 2.4), and a third-party package must print the
 * canonical shapes instead.
 */

const { isKnownNormalizer, FIRST_PARTY_NORMALIZERS, NORMALIZER_NAMES } = require('./normalizers');

/** The same file-name rules as FILE_NAME_RE in loader.js / widgets/package-manifest.ts. */
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
/** Manifest sources that count as bundled (the image ships them, and phase 2 seeds them into the database). */
const BUNDLED_SOURCES = new Set(['bundled', 'image']);

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function safePathProblem(relPath, label) {
  if (typeof relPath !== 'string' || !relPath) return `${label} must be a file path`;
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[A-Za-z]:/.test(relPath)) return `${label} must be a relative path`;
  if (relPath.split(/[\\/]/).some(part => part === '..' || part === '.')) return `${label} leaves the package folder`;
  if (!FILE_NAME_RE.test(relPath) || relPath.length > 120) return `${label} is not an allowed file name`;
  return null;
}

/**
 * Validate `manifest.collector`. Returns an error string, or null when it is valid.
 * @param {{ collector?: unknown }} manifest
 * @param {{ source?: string } | undefined} ctx
 * @returns {string | null}
 */
function validateCollectorSection(manifest, ctx = undefined) {
  const collector = manifest && manifest.collector;
  if (!isObject(collector)) return 'collector must be an object';

  if (!Array.isArray(collector.tiers) || collector.tiers.length === 0) {
    return 'collector.tiers must be a non-empty list';
  }
  const tierNames = new Set();
  for (const tier of collector.tiers) {
    if (!isObject(tier)) return 'each collector tier must be an object';
    if (typeof tier.name !== 'string' || !tier.name.trim()) return 'a collector tier needs a name';
    if (tierNames.has(tier.name)) return `duplicate collector tier "${tier.name}"`;
    tierNames.add(tier.name);
    if (!Array.isArray(tier.probes) || tier.probes.some(p => typeof p !== 'string' || !p)) {
      return `tier "${tier.name}" needs a list of probe names`;
    }
    if (!Number.isFinite(tier.periodMs) || tier.periodMs < 0) return `tier "${tier.name}" needs periodMs`;
  }

  const probesProblem = safePathProblem(collector.probes, 'collector.probes');
  if (probesProblem) return probesProblem;

  if (!isKnownNormalizer(collector.normalizer)) {
    return `collector.normalizer must be one of ${NORMALIZER_NAMES.join(', ')}`;
  }

  const bundled = !ctx || ctx.source === undefined || ctx.source === null || BUNDLED_SOURCES.has(ctx.source);
  if (!bundled && FIRST_PARTY_NORMALIZERS.includes(collector.normalizer)) {
    return `collector.normalizer "${collector.normalizer}" is only available to bundled first-party packages`;
  }
  return null;
}

module.exports = { validateCollectorSection, FILE_NAME_RE, BUNDLED_SOURCES, FIRST_PARTY_NORMALIZERS };
