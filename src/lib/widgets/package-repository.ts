/** Which GitHub repository a package came from. Pure: shared by the package store, the bundled seed and update checks. */

export const BUILTIN_REPO_ID = 'bosun';
export const BUILTIN_REPO = 'reallango/Bosun';

/**
 * The repository a package belongs to. Bundled packages are the built-in repository's packages; a GitHub package
 * without a recorded repository predates multiple repositories and is also the built-in one. Zip uploads belong to none.
 */
export function packageRepository(pkg: { source: string; sourceRepo?: string | null }): string | null {
  if (pkg.source === 'bundled') return BUILTIN_REPO;
  if (pkg.source === 'github') return pkg.sourceRepo ?? BUILTIN_REPO;
  return null;
}
