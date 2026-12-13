import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  configs: [] as Record<string, unknown>[],
  commands: [] as string[],
  run: vi.fn(async (_serverId: string, command: string) => {
    h.commands.push(command);
    const m = /BOSUN_PARAMS='([^']*)'/.exec(command);
    return { stdout: JSON.stringify(m ? JSON.parse(m[1]) : {}), stderr: '', exitCode: 0, timedOut: false };
  }),
}));

vi.mock('@/lib/db/rqlite-client', () => {
  class FakeClient {
    async query(sql: string) {
      if (/FROM servers/.test(sql)) return { values: [['s1', 'linux']] };
      if (/FROM widgets/.test(sql)) return { columns: ['config'], values: h.configs.map(c => [JSON.stringify(c)]) };
      return { values: [] };
    }
    async execute() { return { rows_affected: 1 }; }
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
vi.mock('@/lib/widgets/materialize-db', () => ({ getPackageFile: async () => '# fake script\n' }));
vi.mock('@/lib/widgets/package-secrets', () => ({ getPackageSecrets: async () => ({}) }));
vi.mock('@/lib/widgets/credentials', () => ({
  resolveCredentialUses: async () => ({ env: {}, secrets: [] }),
  CredentialError: class extends Error {},
}));
vi.mock('@/lib/crypto/keys', () => ({ decrypt: (v: string) => v }));
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'k' }));

import { invalidateDatasets, loadDataset, type LoadedSpec } from './execute';

const params = {
  backends: { type: 'string' as const, maxLength: 64, pattern: '^[a-z,]*$', default: 'none' },
  access: { type: 'string' as const, values: ['direct', 'sudo'], maxLength: 16, default: 'direct' },
};
const loaded = {
  type: 'vm_args', packageId: 'vm', network: [], credentials: [],
  spec: {
    version: 2,
    scripts: { vms: { as: 'service', timeoutSec: 10, linux: 'scripts/vms.sh', params } },
    datasets: { vms: { script: 'vms', cacheSec: 30, permission: 'vm.view', args: { backends: 'config.vm.usable_csv', access: 'config.vm.access' } } },
    actions: [], view: { type: 'layout', blocks: [] },
  },
} as unknown as LoadedSpec;

describe('loadDataset fills a declared argument from the stored widget settings', () => {
  beforeEach(async () => {
    h.configs = [];
    h.commands = [];
    h.run.mockClear();
    await invalidateDatasets('vm_args', null);
  });

  it('passes the stored values to the script when the caller gives no arguments', async () => {
    h.configs = [{ vm: { usable_csv: 'libvirt,incus', access: 'sudo' } }];
    const r = await loadDataset('s1', loaded, 'vms', {});
    expect(r.data).toEqual({ backends: 'libvirt,incus', access: 'sudo' });
  });

  it('lets an explicit argument win over the stored value', async () => {
    h.configs = [{ vm: { usable_csv: 'libvirt', access: 'direct' } }];
    const r = await loadDataset('s1', loaded, 'vms', { backends: 'incus' });
    expect(r.data).toEqual({ backends: 'incus', access: 'direct' });
  });

  it('behaves as before without a stored instance or a stored key', async () => {
    h.configs = [];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'none', access: 'direct' });
    await invalidateDatasets('vm_args', null);
    h.configs = [{ vm: {} }, { other: true }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'none', access: 'direct' });
  });

  it('ignores a stored value that fails the parameter validation', async () => {
    h.configs = [{ vm: { usable_csv: 'LIBVIRT!', access: 'root' } }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'none', access: 'direct' });
  });

  it('uses the first instance by creation that has the key', async () => {
    h.configs = [{ vm: { access: 'sudo' } }, { vm: { usable_csv: 'incus', access: 'direct' } }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'incus', access: 'sudo' });
  });

  it('keys the cache by the resolved values, so a rescan is not served the old rows', async () => {
    h.configs = [{ vm: { usable_csv: 'libvirt', access: 'direct' } }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'libvirt', access: 'direct' });
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'libvirt', access: 'direct' });
    expect(h.run).toHaveBeenCalledOnce();
    h.configs = [{ vm: { usable_csv: 'incus', access: 'direct' } }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'incus', access: 'direct' });
    expect(h.run).toHaveBeenCalledTimes(2);
  });

  it('does not read the widget settings for a dataset that declares no args', async () => {
    const plain = {
      ...loaded,
      spec: { ...loaded.spec, datasets: { vms: { script: 'vms', cacheSec: 30, permission: 'vm.view' } } },
    } as unknown as LoadedSpec;
    expect((await loadDataset('s1', plain, 'vms', {})).data).toEqual({ backends: 'none', access: 'direct' });
    expect(h.run).toHaveBeenCalledOnce();
  });
});
