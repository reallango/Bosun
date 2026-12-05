'use strict';

/**
 * The collection cutover flag (`app_config` key `os.collection_mode`).
 *
 * `legacy` is the default and changes nothing. `package` collects through the OS package's probe file and named
 * normalizer. `shadow` writes the legacy result as today and also runs the package path on the same poll to compare
 * the two; it doubles the SSH commands per poll. An unknown value behaves as `legacy` and is logged once.
 */

const COLLECTION_MODE_KEY = 'os.collection_mode';
const COLLECTION_MODES = Object.freeze(['legacy', 'shadow', 'package']);
const DEFAULT_COLLECTION_MODE = 'legacy';

const COLLECTION_MODE_DESCRIPTION =
  'How the poller collects metrics. legacy: the built-in code path (default). package: the OS package probe file ' +
  'and normalizer. shadow: write the legacy result and also run the package path on the same poll, comparing both ' +
  '(doubles the SSH commands per poll).';

/**
 * Parse a stored value. Missing/empty means the default with no warning; a non-empty unknown value means the
 * default plus `unknown: true`, so the caller can log it once.
 * @param {unknown} value
 * @returns {{ mode: 'legacy' | 'shadow' | 'package', unknown: boolean, value: string | null }}
 */
function parseCollectionMode(value) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return { mode: DEFAULT_COLLECTION_MODE, unknown: false, value: null };
  }
  const text = String(value).trim();
  if (COLLECTION_MODES.includes(text)) return { mode: text, unknown: false, value: text };
  return { mode: DEFAULT_COLLECTION_MODE, unknown: true, value: text };
}

/** Validate a value written through the API. */
function isCollectionMode(value) {
  return typeof value === 'string' && COLLECTION_MODES.includes(value);
}

module.exports = {
  COLLECTION_MODE_KEY,
  COLLECTION_MODES,
  DEFAULT_COLLECTION_MODE,
  COLLECTION_MODE_DESCRIPTION,
  parseCollectionMode,
  isCollectionMode,
};
