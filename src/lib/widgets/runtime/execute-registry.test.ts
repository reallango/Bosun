import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  run: vi.fn(async () => ({
    stdout: 'BOSUN_REGISTRY_ROWS {"docker_images":1,"rows":[{"container":"web","stack":"","service":"","image":"nginx:1","local_digest":"sha256:x","type":"normal","note":"","maybe":false}]}\n',
    stderr: '', exitCode: 0, timedOut: false,
  })),
  check: vi.fn(async () => ({
    rows: [{ container: 'web', image: 'nginx:1', update: 'up to date', registry: 'docker.io', login: 'anonymous' }],
    summary: { available: 0, total: 1, checked: 1, unknown: 0, needs_login: false, rate_limited: false, rate_limited_at: '', skipped: 0 },
  })),
  executed: [] as { sql: string; params: unknown[] }[],
}));

vi.mock('@/lib/db/rqlite-client', () => {
  class FakeClient {
    private async post(_path: string, body: unknown) {
      const [sql] = (body as [string, ...unknown[]][])[0];
      if (/FROM servers/.test(sql)) return { values: [['s1', 'linux']] };
      return { values: [] };
    }
    async query(sql: string, params: unknown[] = []) {
      return this.post('query', [[sql, ...params]]);
    }
    async execute(sql: string, params: unknown[] = []) {
      h.executed.push({ sql, params });
      await this.post('execute', [[sql, ...params]]);
      return { rows_affected: 1 };
    }
  }
  return {
    rqlite: new FakeClient(),
    rowsToObjects: (r: { columns?: string[]; values?: unknown[][] }) =>
      (r.values ?? []).map(v => Object.fromEntries((r.columns ?? []).map((c, i) => [c, v[i]]))),
  };
});
vi.mock('@/lib/ssh/connection-pool', () => ({ runOnServerId: h.run }));
vi.mock('@/lib/ssh/shell-target', () => ({
  loadShellTarget: async () => null, assertShellAccountSafe: async () => undefined,
  runOnShellTarget: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false }),
  ShellUnavailableError: class extends Error {},
}));
vi.mock('@/lib/widgets/materialize-db', () => ({
  getPackageFile: async (_packageId: string, file: string) => file === 'scripts/image_updates.sh' ? '# fake script\n' : null,
}));
vi.mock('@/lib/widgets/package-secrets', () => ({ getPackageSecrets: async () => ({}) }));
vi.mock('@/lib/widgets/credentials', () => ({
  resolveCredentialUses: async () => ({ env: {}, secrets: [] }),
  CredentialError: class extends Error {},
}));
vi.mock('@/lib/collect/registry-run', () => ({
  parseLocalImageRows: (stdout: string) => {
    const line = stdout.split('\n').find(l => l.startsWith('BOSUN_REGISTRY_ROWS '));
    return line ? JSON.parse(line.slice('BOSUN_REGISTRY_ROWS '.length)) : null;
  },
  checkRegistryImages: h.check,
  registryLoginById: async () => null,
  registryLogins: async () => new Map(),
  testRegistryLogin: async () => ({ ok: true, message: 'login works' }),
}));
vi.mock('@/lib/crypto/keys', () => ({ decrypt: (v: string) => v }));
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'k' }));

import { invalidateDatasets, invalidateRegistryDigests, loadDataset, type LoadedSpec } from './execute';

const params = { mode: { type: 'string', values: ['list', 'summary'], maxLength: 10, default: 'list' } };
const loaded = {
  type: 'docker_containers', packageId: 'docker', network: [], credentials: [],
  spec: {
    scripts: { image_updates: { as: 'service', timeoutSec: 30, linux: 'scripts/image_updates.sh', params } },
    datasets: {
      image_updates: { script: 'image_updates', cacheSec: 300, permission: 'docker.view', runtime: 'registry' },
      image_updates_summary: { script: 'image_updates', cacheSec: 300, permission: 'docker.view', runtime: 'registry' },
    },
  },
} as unknown as LoadedSpec;

describe('loadDataset with the registry runtime', () => {
  beforeEach(async () => {
    await invalidateDatasets('docker_containers', null);
    h.run.mockClear();
    h.check.mockClear();
    h.executed.length = 0;
  });

  it('runs the host script for the local list and asks Bosun for the registry rows', async () => {
    await expect(loadDataset('s1', loaded, 'image_updates', {})).resolves.toMatchObject({
      data: [{ container: 'web', image: 'nginx:1', update: 'up to date' }],
    });
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(h.check).toHaveBeenCalledWith(expect.objectContaining({
      packageId: 'docker', serverId: 's1', cacheSec: 300,
      local: { docker_images: 1, rows: [expect.objectContaining({ image: 'nginx:1' })] },
    }));
  });

  it('returns the summary object for the summary dataset', async () => {
    await expect(loadDataset('s1', loaded, 'image_updates_summary', { mode: 'summary' })).resolves.toMatchObject({
      data: { available: 0, total: 1, checked: 1 },
    });
  });

  it('drops the cached result and the stored copy after a registry login change', async () => {
    await loadDataset('s1', loaded, 'image_updates', {});
    await loadDataset('s1', loaded, 'image_updates', {});
    expect(h.run).toHaveBeenCalledTimes(1);
    await invalidateDatasets('docker_containers', ['s1']);
    expect(h.executed).toContainEqual({
      sql: 'DELETE FROM screen_dataset_cache WHERE widget_type = ? AND server_id IN (?)',
      params: ['docker_containers', 's1'],
    });
    await loadDataset('s1', loaded, 'image_updates', {});
    expect(h.run).toHaveBeenCalledTimes(2);
  });

  it('clears every server for an unscoped login, and ignores an empty scope', async () => {
    await loadDataset('s1', loaded, 'image_updates', {});
    const deletes = () => h.executed.filter(e => e.sql.startsWith('DELETE FROM screen_dataset_cache'));
    await invalidateDatasets('docker_containers', []);
    expect(deletes()).toEqual([]);
    await invalidateDatasets('docker_containers', null);
    expect(deletes()).toContainEqual({ sql: 'DELETE FROM screen_dataset_cache WHERE widget_type = ?', params: ['docker_containers'] });
  });

  it('clears the shared digest cache of a changed registry', async () => {
    await invalidateRegistryDigests(['https://index.docker.io/', 'ghcr.io', 'docker.io']);
    const deletes = h.executed.filter(e => e.sql === 'DELETE FROM registry_digests WHERE registry = ?');
    expect(deletes.map(e => e.params)).toEqual([['docker.io'], ['ghcr.io']]);
  });
});
