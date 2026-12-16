'use strict';

/**
 * The OS package API level of this Bosun, and the manifest field that names the level a package needs.
 *
 * Mirrors `src/lib/widgets/api-level.ts`: an OS package says `"requires": { "api": 1 }`; a package without
 * `requires` needs level 1. Raise OS_API_LEVEL when an os.json key gains a meaning an older Bosun cannot honour.
 *
 * Levels:
 *  1  the original format.
 *  2  the canonical `load` probe section (1, 5 and 15 minute load average), so an imported OS can report load.
 *  3  `provisioning.elevation`: how a non-root admin becomes root during provisioning (sudo, doas, ...).
 *  4  `extends`: an OS package inherits sections and files from one parent package (one level only).
 *  5  `provisioning.mode: "package"`: the platform can only be provisioned by the package path, whatever
 *     `os.provisioning_mode` says (Unraid rebuilds its accounts from the flash at every boot); `provisioning`
 *     also merges step by step with the parent's section.
 */

/** The OS package API level of this Bosun. */
const OS_API_LEVEL = 5;

/**
 * Why this Bosun cannot honour an OS package's `requires`, or null when it can (or the package names none).
 * @param {{ api?: number } | null | undefined} requires
 * @returns {string | null}
 */
function osApiLevelProblem(requires) {
  if (!requires || !Number.isFinite(requires.api) || requires.api <= OS_API_LEVEL) return null;
  return `This OS package needs a newer Bosun (OS API level ${requires.api}; this Bosun has ${OS_API_LEVEL}). Update Bosun first.`;
}

module.exports = { OS_API_LEVEL, osApiLevelProblem };
