import { describe, it, expect, vi } from 'vitest';

// A client whose methods need `this`, like RqliteClient: passing `rqlite.query` unbound must fail.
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
vi.mock('@/lib/ssh/connection-pool', () => ({
  runOnServerId: async () => ({ stdout: '{"available":1,"total":2}\n', stderr: '', exitCode: 0, timedOut: false }),
}));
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

import { loadDataset, type LoadedSpec } from './execute';

const params = {
  registry_budget: { type: 'text', maxLength: 20000, maxLines: 200, default: '' },
  registry_cache: { type: 'text', maxLength: 60000, maxLines: 2000, default: '' },
  registry_now: { type: 'number', min: 0, max: 9999999999, integer: true, default: 0 },
  registry_ttl: { type: 'number', min: 0, max: 3600, integer: true, default: 0 },
  registry_probe: { type: 'boolean', default: false },
};
const loaded = {
  type: 'docker_containers', packageId: 'docker', network: [], credentials: [],
  spec: {
    scripts: { image_updates: { as: 'service', timeoutSec: 30, linux: 'scripts/image_updates.sh', params } },
    datasets: { image_updates: { script: 'image_updates', cacheSec: 300, permission: 'docker.view', runtime: 'registry' } },
  },
} as unknown as LoadedSpec;

describe('loadDataset with the registry runtime', () => {
  it('runs when the client methods depend on this', async () => {
    await expect(loadDataset('s1', loaded, 'image_updates', {})).resolves.toMatchObject({ data: { available: 1, total: 2 } });
  });
});
