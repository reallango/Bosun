import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  config: {} as Record<string, string>,
  masterKey: 'test-master-key' as string | null,
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async (sql: string, params?: unknown[]) => {
      let found = m.rows;
      if (/WHERE id = \?/.test(sql)) found = m.rows.filter(r => r.id === params?.[0]);
      if (/WHERE repo = \?/.test(sql)) found = m.rows.filter(r => r.repo === params?.[0]);
      const rows: Record<string, unknown>[] = sql.includes('has_token')
        ? found.map(r => ({ ...r, has_token: r.token_enc ? 1 : 0 }))
        : found;
      const columns = Object.keys(rows[0] ?? {});
      return { columns, values: rows.map(r => columns.map(c => r[c] ?? null)) };
    },
    execute: async (sql: string, params?: unknown[]) => {
      if (/^INSERT INTO widget_repositories/.test(sql)) {
        const [id, name, repo, path, stable_ref, dev_ref, created_by, created_at, token_enc] = params as string[];
        m.rows.push({ id, name, repo, path, stable_ref, dev_ref, builtin: 0, created_by, created_at, token_enc });
      }
      if (/^UPDATE widget_repositories SET token_enc/.test(sql)) {
        const row = m.rows.find(r => r.id === params?.[1]);
        if (row) row.token_enc = params?.[0];
      }
      if (/^DELETE FROM widget_repositories/.test(sql)) m.rows = m.rows.filter(r => r.id !== params?.[0]);
      return { last_insert_id: '', rows_affected: 1 };
    },
  },
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) =>
    (r.values ?? []).map(v => Object.fromEntries(r.columns.map((c, i) => [c, v[i]]))),
}));
vi.mock('@/lib/db/migrations', () => ({
  getConfig: async (key: string) => m.config[key] ?? null,
  setConfig: async (key: string, value: string) => { m.config[key] = value; },
}));
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => m.masterKey }));

import { decrypt } from '@/lib/crypto/keys';
import { clearRepositoryListingCache, listRemotePackagesCached } from './package-source';
import {
  createRepository, deleteRepository, listRepositories, repositorySource, repositoryToken, setRepositoryToken,
  validateAccessToken, RepositoryError,
} from './repositories';

const builtin = {
  id: 'bosun', name: 'Bosun', repo: 'reallango/Bosun', path: 'widgets', stable_ref: 'main', dev_ref: 'dev',
  builtin: 1, created_by: null, created_at: 'x', token_enc: null,
};

const TOKEN = 'github_pat_11ABCTOKENVALUE';
const MANIFEST = (id: string) => JSON.stringify({ schema: 1, id, name: id, version: '0.0.1', widgets: [{ type: `${id}_w`, display_name: id }] });

beforeEach(() => {
  m.rows = [{ ...builtin }];
  m.config = { 'widgets.source_repo': 'bosun' };
  m.masterKey = 'test-master-key';
});

describe('a widget repository access token', () => {
  it('is stored encrypted and decrypts only on the server', async () => {
    const repo = await createRepository({ repo: 'example-org/private-widgets', path: 'widgets' }, 'u1', TOKEN);
    expect(repo.hasToken).toBe(true);
    const stored = m.rows.find(r => r.id === repo.id)!.token_enc;
    expect(stored).toBeTruthy();
    expect(stored).not.toContain(TOKEN);
    expect(decrypt(String(stored), 'test-master-key')).toBe(TOKEN);
    expect(await repositoryToken(repo.id)).toBe(TOKEN);
    expect((await repositorySource(repo)).token).toBe(TOKEN);
  });

  it('never appears in a repository object or in a JSON response', async () => {
    const repo = await createRepository({ repo: 'example-org/private-widgets' }, 'u1', TOKEN);
    const listed = (await listRepositories()).find(r => r.id === repo.id)!;
    const text = JSON.stringify(listed);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(String(m.rows.find(r => r.id === repo.id)!.token_enc));
    expect(listed.hasToken).toBe(true);
    expect(Object.keys(listed)).not.toContain('token_enc');
    expect(Object.keys(listed)).not.toContain('token');
  });

  it('is set, replaced and removed, and a removal really forgets it', async () => {
    const repo = await createRepository({ repo: 'example-org/private-widgets' });
    expect(repo.hasToken).toBe(false);
    expect(await repositoryToken(repo.id)).toBeNull();

    const set = await setRepositoryToken(repo.id, TOKEN);
    expect(set.hasToken).toBe(true);
    expect(await repositoryToken(repo.id)).toBe(TOKEN);

    const replaced = await setRepositoryToken(repo.id, 'github_pat_REPLACEMENT');
    expect(replaced.hasToken).toBe(true);
    expect(await repositoryToken(repo.id)).toBe('github_pat_REPLACEMENT');

    const removed = await setRepositoryToken(repo.id, null);
    expect(removed.hasToken).toBe(false);
    expect(m.rows.find(r => r.id === repo.id)!.token_enc).toBeNull();
    expect(await repositoryToken(repo.id)).toBeNull();
    expect((await repositorySource(removed)).token).toBeNull();
  });

  it('cannot decrypt with a different master key (encryption at rest)', async () => {
    const repo = await createRepository({ repo: 'example-org/private-widgets' }, 'u1', TOKEN);
    m.masterKey = 'another-master-key';
    // An unreadable token is a clear error, never an anonymous request that looks like an empty repository.
    await expect(repositoryToken(repo.id)).rejects.toMatchObject({ status: 503, code: 'TOKEN_UNREADABLE' });
    await expect(repositorySource(repo)).rejects.toMatchObject({ status: 503 });
    m.masterKey = null;
    await expect(repositoryToken(repo.id)).rejects.toMatchObject({ status: 503, code: 'NO_MASTER_KEY' });
    await expect(setRepositoryToken(repo.id, TOKEN)).rejects.toMatchObject({ status: 503, code: 'NO_MASTER_KEY' });
  });

  it('belongs to its row: the built-in repository has none and deleting a repository deletes its token', async () => {
    await expect(setRepositoryToken('bosun', TOKEN)).rejects.toMatchObject({ status: 409, code: 'BUILTIN' });
    const repo = await createRepository({ repo: 'example-org/private-widgets' }, 'u1', TOKEN);
    await deleteRepository(repo.id);
    expect(m.rows.find(r => r.id === repo.id)).toBeUndefined();
    expect(await repositoryToken(repo.id)).toBeNull();
  });

  it('validates one line, no whitespace or control characters, bounded length', () => {
    expect(validateAccessToken(TOKEN)).toBeNull();
    expect(validateAccessToken('two words')).toMatch(/no spaces/);
    expect(validateAccessToken('line\nbreak')).toMatch(/no spaces|control/);
    expect(validateAccessToken('tab\there')).toMatch(/no spaces|control/);
    expect(validateAccessToken('x'.repeat(256))).toMatch(/at most 255/);
    expect(validateAccessToken('')).toMatch(/must not be empty/);
    expect(validateAccessToken(42)).toMatch(/must be text/);
  });

  it('never echoes an invalid token in the error', async () => {
    const bad = 'ghp_secret value';
    await expect(createRepository({ repo: 'example-org/private-widgets' }, 'u1', bad))
      .rejects.toSatisfy((err: unknown) => err instanceof RepositoryError && !err.message.includes('ghp_secret'));
    const repo = await createRepository({ repo: 'example-org/private-widgets' });
    await expect(setRepositoryToken(repo.id, bad))
      .rejects.toSatisfy((err: unknown) => err instanceof RepositoryError && !err.message.includes('ghp_secret'));
  });

  it('drops the cached listing when its token changes, and when the repository is removed', async () => {
    const repo = await createRepository({ repo: 'example-org/private-widgets', path: 'widgets' });
    clearRepositoryListingCache();
    const source = { repo: repo.repo, path: repo.path, token: null };
    const listingOf = (id: string) => async (url: string) => {
      const respond = (status: number, body = '') => ({ ok: status < 400, status, headers: { get: () => null }, text: async () => body });
      const raw = url.match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/widgets\/([^/]+)\/manifest\.json$/);
      if (raw) return respond(200, MANIFEST(decodeURIComponent(raw[1])));
      const api = url.match(/contents\/([^?]*)\?ref=/);
      if (!api) return respond(404);
      const dir = decodeURIComponent(api[1]);
      if (dir === 'widgets') return respond(200, JSON.stringify([{ name: id, type: 'dir', path: `widgets/${id}` }]));
      if (dir === `widgets/${id}`) return respond(200, JSON.stringify([{ name: 'manifest.json', type: 'file', path: `widgets/${id}/manifest.json` }]));
      if (dir === `widgets/${id}/manifest.json`) return respond(200, MANIFEST(id));
      return respond(404);
    };
    const first = await listRemotePackagesCached('main', false, source, listingOf('alpha') as never);
    expect(first.packages.map(p => p.id)).toEqual(['alpha']);
    // A second read is cached even though the branch now lists another package.
    const cached = await listRemotePackagesCached('main', false, source, listingOf('beta') as never);
    expect(cached.packages.map(p => p.id)).toEqual(['alpha']);

    await setRepositoryToken(repo.id, TOKEN);
    const afterToken = await listRemotePackagesCached('main', false, { ...source, token: TOKEN }, listingOf('beta') as never);
    expect(afterToken.packages.map(p => p.id)).toEqual(['beta']);

    await deleteRepository(repo.id);
    const afterDelete = await listRemotePackagesCached('main', false, source, listingOf('alpha') as never);
    expect(afterDelete.packages.map(p => p.id)).toEqual(['alpha']);
  });
});
