/** Widget package repositories: the built-in Bosun repository plus repositories an administrator adds. */
import crypto from 'crypto';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { getConfig, setConfig } from '@/lib/db/migrations';
import { normalizeRepositoryInput, type RepositoryInput } from './repository-input';
import { BUILTIN_REPO_ID, BUILTIN_REPO } from './package-repository';

export { BUILTIN_REPO_ID, BUILTIN_REPO } from './package-repository';

export interface PackageRepository {
  id: string;
  name: string;
  /** owner/name on github.com */
  repo: string;
  path: string;
  stableRef: string;
  devRef: string;
  builtin: boolean;
  createdBy: string | null;
  createdAt: string;
}

/** What fetching one package needs: where on github.com, and under which folder. */
export interface SourceRepository { repo: string; path: string }

export const DEFAULT_SOURCE_REPOSITORY: SourceRepository = { repo: BUILTIN_REPO, path: 'widgets' };

export class RepositoryError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'REPOSITORY_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function toRepository(row: Record<string, unknown>): PackageRepository {
  return {
    id: String(row.id), name: String(row.name), repo: String(row.repo), path: String(row.path),
    stableRef: String(row.stable_ref), devRef: String(row.dev_ref), builtin: Number(row.builtin) === 1,
    createdBy: row.created_by ? String(row.created_by) : null, createdAt: String(row.created_at),
  };
}

export async function listRepositories(): Promise<PackageRepository[]> {
  return rowsToObjects(await rqlite.query('SELECT * FROM widget_repositories ORDER BY builtin DESC, name')).map(toRepository);
}

export async function getRepository(id: string): Promise<PackageRepository | null> {
  const row = rowsToObjects(await rqlite.query('SELECT * FROM widget_repositories WHERE id = ?', [id]))[0];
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
    builtin: true, createdBy: null, createdAt: '',
  };
}

export async function selectRepository(id: string): Promise<PackageRepository> {
  const repo = await getRepository(id);
  if (!repo) throw new RepositoryError('Repository not found', 404, 'NOT_FOUND');
  await setConfig('widgets.source_repo', id);
  return repo;
}

export async function createRepository(input: Partial<RepositoryInput>, userId?: string | null): Promise<PackageRepository> {
  const normalized = normalizeRepositoryInput(input);
  if (!normalized.ok) throw new RepositoryError(normalized.error, 400, 'VALIDATION');
  const { name, repo, path, stableRef, devRef } = normalized.value;
  const exists = rowsToObjects(await rqlite.query('SELECT id FROM widget_repositories WHERE repo = ?', [repo]))[0];
  if (exists) throw new RepositoryError(`${repo} is already in the list`, 409, 'DUPLICATE');
  const id = crypto.randomUUID();
  await rqlite.execute(
    `INSERT INTO widget_repositories (id, name, repo, path, stable_ref, dev_ref, builtin, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [id, name, repo, path, stableRef, devRef, userId ?? null, new Date().toISOString()],
  );
  return (await getRepository(id))!;
}

export async function deleteRepository(id: string): Promise<void> {
  const repo = await getRepository(id);
  if (!repo) throw new RepositoryError('Repository not found', 404, 'NOT_FOUND');
  if (repo.builtin) throw new RepositoryError('The built-in Bosun repository cannot be removed', 409, 'BUILTIN');
  await rqlite.execute('DELETE FROM widget_repositories WHERE id = ?', [id]);
  // Packages already installed from it stay installed; the list just goes back to the built-in repository.
  if ((await getConfig('widgets.source_repo')) === id) await setConfig('widgets.source_repo', BUILTIN_REPO_ID);
}
