/** Which GitHub repository a package came from. Pure: shared by the package store, the bundled seed and update checks. */

export const BUILTIN_REPO_ID = 'bosun';
export const BUILTIN_REPO = 'reallango/Bosun';

/**
 * What fetching one package needs: where on github.com, and under which folder. `token` is a repository's decrypted
 * access token, present only while one request is made: it is never stored in this shape and never leaves the server.
 */
export interface SourceRepository { repo: string; path: string; token?: string | null }

export const DEFAULT_SOURCE_REPOSITORY: SourceRepository = { repo: BUILTIN_REPO, path: 'widgets' };

/**
 * The repository a package belongs to. Bundled packages are the built-in repository's packages; a GitHub package
 * without a recorded repository predates multiple repositories and is also the built-in one. Zip uploads belong to none.
 */
export function packageRepository(pkg: { source: string; sourceRepo?: string | null }): string | null {
  if (pkg.source === 'bundled') return BUILTIN_REPO;
  if (pkg.source === 'github') return pkg.sourceRepo ?? BUILTIN_REPO;
  return null;
}
