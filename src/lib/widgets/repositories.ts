/** Widget package repositories: the built-in Bosun repository plus repositories an administrator adds. */
import crypto from 'crypto';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { getConfig, setConfig } from '@/lib/db/migrations';
import { decrypt, encrypt } from '@/lib/crypto/keys';
import { getMasterKey } from '@/lib/secrets';
import { normalizeRepositoryInput, type RepositoryInput } from './repository-input';
import { BUILTIN_REPO_ID, BUILTIN_REPO, type SourceRepository } from './package-repository';
import { clearRepositoryListingCache } from './package-source';

export { BUILTIN_REPO_ID, BUILTIN_REPO, DEFAULT_SOURCE_REPOSITORY, type SourceRepository } from './package-repository';

export interface PackageRepository {
  id: string;
  name: string;
  /** owner/name on github.com */
  repo: string;
  path: string;
  stableRef: string;
  devRef: string;
  builtin: boolean;
  /** True when an access token is stored. The token itself is never part of this object. */
  hasToken: boolean;
  createdBy: string | null;
  createdAt: string;
}

export class RepositoryError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'REPOSITORY_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** One line of printable text: GitHub's fine-grained tokens are shorter than this. */
export const MAX_ACCESS_TOKEN_LENGTH = 255;

/**
 * Why a value cannot be an access token, or null when it can. A token must be one line with no whitespace or control
 * characters, or an Authorization header built from it would be malformed.
 */
export function validateAccessToken(value: unknown): string | null {
  if (typeof value !== 'string') return 'Access token must be text';
  if (!value.length) return 'Access token must not be empty';
  if (value.length > MAX_ACCESS_TOKEN_LENGTH) return `Access token must be at most ${MAX_ACCESS_TOKEN_LENGTH} characters`;
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return 'Access token must be one line with no spaces or control characters';
  return null;
}

/**
 * The columns every repository read selects. `token_enc` is deliberately absent: the ciphertext is read only by
 * {@link repositoryToken}, server side, and never reaches a response or any other consumer of a repository row.
 */
const REPOSITORY_COLUMNS = `id, name, repo, path, stable_ref, dev_ref, builtin, created_by, created_at,
  CASE WHEN token_enc IS NOT NULL AND token_enc != '' THEN 1 ELSE 0 END AS has_token`;

function toRepository(row: Record<string, unknown>): PackageRepository {
  return {
    id: String(row.id), name: String(row.name), repo: String(row.repo), path: String(row.path),
    stableRef: String(row.stable_ref), devRef: String(row.dev_ref), builtin: Number(row.builtin) === 1,
    hasToken: Number(row.has_token) === 1,
    createdBy: row.created_by ? String(row.created_by) : null, createdAt: String(row.created_at),
  };
}

export async function listRepositories(): Promise<PackageRepository[]> {
  return rowsToObjects(await rqlite.query(`SELECT ${REPOSITORY_COLUMNS} FROM widget_repositories ORDER BY builtin DESC, name`))
    .map(toRepository);
}

export async function getRepository(id: string): Promise<PackageRepository | null> {
  const row = rowsToObjects(await rqlite.query(`SELECT ${REPOSITORY_COLUMNS} FROM widget_repositories WHERE id = ?`, [id]))[0];
  return row ? toRepository(row) : null;
}

/** The repository packages are listed from; the built-in one when the setting is missing or stale. */
export async function selectedRepository(): Promise<PackageRepository> {
  const id = (await getConfig('widgets.source_repo')) || BUILTIN_REPO_ID;
  const found = await getRepository(id);
  if (found) return found;
  const builtin = await getRepository(BUILTIN_REPO_ID);
  if (builtin) return builtin;
  return {
    id: BUILTIN_REPO_ID, name: 'Bosun', repo: BUILTIN_REPO, path: 'widgets', stableRef: 'main', devRef: 'dev',
    builtin: true, hasToken: false, createdBy: null, createdAt: '',
  };
}

export async function selectRepository(id: string): Promise<PackageRepository> {
  const repo = await getRepository(id);
  if (!repo) throw new RepositoryError('Repository not found', 404, 'NOT_FOUND');
  await setConfig('widgets.source_repo', id);
  return repo;
}

function masterKey(): string {
  const key = getMasterKey();
  if (!key) throw new RepositoryError('The master key is not available, so an access token cannot be stored.', 503, 'NO_MASTER_KEY');
  return key;
}

/** Encrypt one validated token for storage. The plaintext is never logged, returned or written anywhere else. */
function encryptAccessToken(token: unknown): string {
  const problem = validateAccessToken(token);
  if (problem) throw new RepositoryError(problem, 400, 'VALIDATION');
  return encrypt(token as string, masterKey());
}

export async function createRepository(
  input: Partial<RepositoryInput>, userId?: string | null, token: unknown = null,
): Promise<PackageRepository> {
  const normalized = normalizeRepositoryInput(input);
  if (!normalized.ok) throw new RepositoryError(normalized.error, 400, 'VALIDATION');
  const { name, repo, path, stableRef, devRef } = normalized.value;
  if (token !== null && token !== undefined) {
    const problem = validateAccessToken(token);
    if (problem) throw new RepositoryError(problem, 400, 'VALIDATION');
  }
  const exists = rowsToObjects(await rqlite.query('SELECT id FROM widget_repositories WHERE repo = ?', [repo]))[0];
  if (exists) throw new RepositoryError(`${repo} is already in the list`, 409, 'DUPLICATE');
  const tokenEnc = token === null || token === undefined ? null : encrypt(token as string, masterKey());
  const id = crypto.randomUUID();
  await rqlite.execute(
    `INSERT INTO widget_repositories (id, name, repo, path, stable_ref, dev_ref, builtin, created_by, created_at, token_enc)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    [id, name, repo, path, stableRef, devRef, userId ?? null, new Date().toISOString(), tokenEnc],
  );
  return (await getRepository(id))!;
}

/** Set, replace (a string) or remove (null) a repository's access token. The built-in repository never has one. */
export async function setRepositoryToken(id: string, token: string | null): Promise<PackageRepository> {
  const repo = await getRepository(id);
  if (!repo) throw new RepositoryError('Repository not found', 404, 'NOT_FOUND');
  if (repo.builtin) throw new RepositoryError('The built-in Bosun repository cannot have an access token', 409, 'BUILTIN');
  const tokenEnc = token === null ? null : encryptAccessToken(token);
  await rqlite.execute('UPDATE widget_repositories SET token_enc = ? WHERE id = ?', [tokenEnc, id]);
  clearRepositoryListingCache(repo.repo);
  return (await getRepository(id))!;
}

/**
 * A repository's decrypted access token, or null when it has none.
 * Server side only: the caller uses it to sign one request to GitHub and must never return or log it. A stored token
 * that this node cannot read is an error, not "no token": asking GitHub anonymously would look like an empty or
 * missing private repository.
 */
export async function repositoryToken(id: string): Promise<string | null> {
  const row = rowsToObjects(await rqlite.query('SELECT token_enc FROM widget_repositories WHERE id = ?', [id]))[0];
  const stored = row?.token_enc;
  if (!stored) return null;
  const key = getMasterKey();
  if (!key) throw new RepositoryError('The access token cannot be read: the master key is not available', 503, 'NO_MASTER_KEY');
  try {
    return decrypt(String(stored), key);
  } catch {
    throw new RepositoryError('The access token cannot be read with this master key; set it again', 503, 'TOKEN_UNREADABLE');
  }
}

/** What fetching this repository's packages needs, including its token while the request is made. */
export async function repositorySource(repository: PackageRepository): Promise<SourceRepository> {
  const token = repository.hasToken ? await repositoryToken(repository.id) : null;
  return { repo: repository.repo, path: repository.path, token };
}

export async function deleteRepository(id: string): Promise<void> {
  const repo = await getRepository(id);
  if (!repo) throw new RepositoryError('Repository not found', 404, 'NOT_FOUND');
  if (repo.builtin) throw new RepositoryError('The built-in Bosun repository cannot be removed', 409, 'BUILTIN');
  // The token lives in the row, so it goes with it.
  await rqlite.execute('DELETE FROM widget_repositories WHERE id = ?', [id]);
  clearRepositoryListingCache(repo.repo);
  // Packages already installed from it stay installed; the list just goes back to the built-in repository.
  if ((await getConfig('widgets.source_repo')) === id) await setConfig('widgets.source_repo', BUILTIN_REPO_ID);
}
