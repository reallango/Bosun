import { describe, expect, it, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  config: {} as Record<string, string>,
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async (sql: string, params?: unknown[]) => {
      const columns = Object.keys(m.rows[0] ?? {});
      let found = m.rows;
      if (/WHERE id = \?/.test(sql)) found = m.rows.filter(r => r.id === params?.[0]);
      if (/WHERE repo = \?/.test(sql)) found = m.rows.filter(r => r.repo === params?.[0]);
      return { columns, values: found.map(r => columns.map(c => r[c])) };
    },
    execute: async (sql: string, params?: unknown[]) => {
      if (/^INSERT INTO widget_repositories/.test(sql)) {
        const [id, name, repo, path, stable_ref, dev_ref, , created_by, created_at] = params as string[];
        m.rows.push({ id, name, repo, path, stable_ref, dev_ref, builtin: 0, created_by, created_at });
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

import { createRepository, deleteRepository, listRepositories, selectedRepository } from './repositories';

const builtin = {
  id: 'bosun', name: 'Bosun', repo: 'reallango/Bosun', path: 'widgets', stable_ref: 'main', dev_ref: 'dev',
  builtin: 1, created_by: null, created_at: 'x',
};

beforeEach(() => {
  m.rows = [{ ...builtin }];
  m.config = { 'widgets.source_repo': 'bosun' };
});

describe('widget repositories', () => {
  it('lists and selects the built-in repository by default', async () => {
    expect(await listRepositories()).toMatchObject([{ id: 'bosun', repo: 'reallango/Bosun', builtin: true }]);
    expect(await selectedRepository()).toMatchObject({ id: 'bosun', path: 'widgets' });
  });

  it('validates and adds a repository, refusing a duplicate', async () => {
    const created = await createRepository({ name: 'Acme', repo: 'https://github.com/acme/widgets', path: 'packages', stableRef: 'release', devRef: 'next' }, 'u1');
    expect(created).toMatchObject({ name: 'Acme', repo: 'acme/widgets', path: 'packages', stableRef: 'release', devRef: 'next', builtin: false });
    await expect(createRepository({ repo: 'acme/widgets' })).rejects.toMatchObject({ status: 409, code: 'DUPLICATE' });
    await expect(createRepository({ repo: 'acme/widgets', path: '/bad' })).rejects.toMatchObject({ status: 400 });
  });

  it('cannot remove the built-in repository, and removing the selected one falls back to it', async () => {
    await expect(deleteRepository('bosun')).rejects.toMatchObject({ status: 409, code: 'BUILTIN' });
    const extra = await createRepository({ repo: 'acme/widgets' });
    m.config['widgets.source_repo'] = extra.id;
    await deleteRepository(extra.id);
    expect(m.config['widgets.source_repo']).toBe('bosun');
  });
});
