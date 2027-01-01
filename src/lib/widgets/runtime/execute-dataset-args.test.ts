import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  /** Every widget of the type on the server, oldest first: the instance scope filters this list by id. */
  widgets: [] as { id: string; config: Record<string, unknown> }[],
  commands: [] as string[],
  run: vi.fn(async (_serverId: string, command: string) => {
    h.commands.push(command);
    const m = /BOSUN_PARAMS='([^']*)'/.exec(command);
    return { stdout: JSON.stringify(m ? JSON.parse(m[1]) : {}), stderr: '', exitCode: 0, timedOut: false };
  }),
}));

vi.mock('@/lib/db/rqlite-client', () => {
  class FakeClient {
    async query(sql: string, params: unknown[] = []) {
      if (/FROM servers/.test(sql)) return { values: [['s1', 'linux']] };
      if (/FROM widgets/.test(sql)) {
        const only = /AND id = \?/.test(sql) ? String(params[2] ?? '') : null;
        const rows = h.widgets.filter(w => only === null || w.id === only);
        return { columns: ['config'], values: rows.map(w => [JSON.stringify(w.config)]) };
      }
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

import { invalidateDatasets, loadDataset, resolveDatasetArgs, type LoadedSpec } from './execute';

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
    h.widgets = [];
    h.commands = [];
    h.run.mockClear();
    await invalidateDatasets('vm_args', null);
  });

  it('passes the stored values to the script when the caller gives no arguments', async () => {
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'libvirt,incus', access: 'sudo' } } }];
    const r = await loadDataset('s1', loaded, 'vms', {});
    expect(r.data).toEqual({ backends: 'libvirt,incus', access: 'sudo' });
  });

  it('lets an explicit argument win over the stored value', async () => {
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'direct' } } }];
    const r = await loadDataset('s1', loaded, 'vms', { backends: 'incus' });
    expect(r.data).toEqual({ backends: 'incus', access: 'direct' });
  });

  it('behaves as before without a stored instance or a stored key', async () => {
    h.widgets = [];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'none', access: 'direct' });
    await invalidateDatasets('vm_args', null);
    h.widgets = [{ id: 'w1', config: { vm: {} } }, { id: 'w2', config: { other: true } }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'none', access: 'direct' });
  });

  it('ignores a stored value that fails the parameter validation', async () => {
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'LIBVIRT!', access: 'root' } } }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'none', access: 'direct' });
  });

  it('uses the first instance by creation that has the key', async () => {
    h.widgets = [{ id: 'w1', config: { vm: { access: 'sudo' } } }, { id: 'w2', config: { vm: { usable_csv: 'incus', access: 'direct' } } }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'incus', access: 'sudo' });
  });

  it('refuses a locked argument from the caller, and an invalid stored value instead of using the default', async () => {
    const locked = { ...loaded, spec: { ...loaded.spec, datasets: { vms: { ...loaded.spec.datasets!.vms, lockedArgs: ['backends'] } } } } as LoadedSpec;
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'direct' } } }];
    await expect(loadDataset('s1', locked, 'vms', { backends: 'incus' })).rejects.toMatchObject({ status: 400, code: 'ARG_LOCKED' });
    expect(h.run).not.toHaveBeenCalled();
    expect((await loadDataset('s1', locked, 'vms', { access: 'sudo' })).data).toEqual({ backends: 'libvirt', access: 'sudo' });
    // The route resolves first (for its cache key) and passes the result on: that is not a caller-sent value.
    const values = await resolveDatasetArgs('s1', locked, 'vms', {});
    expect((await loadDataset('s1', locked, 'vms', values, { resolved: true })).data).toEqual({ backends: 'libvirt', access: 'direct' });
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'LIBVIRT!' } } }];
    await expect(loadDataset('s1', locked, 'vms', {})).rejects.toMatchObject({ status: 400, code: 'INVALID_SETTING' });
  });

  it('keys the cache by the resolved values, so a rescan is not served the old rows', async () => {
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'direct' } } }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'libvirt', access: 'direct' });
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'libvirt', access: 'direct' });
    expect(h.run).toHaveBeenCalledOnce();
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'incus', access: 'direct' } } }];
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'incus', access: 'direct' });
    expect(h.run).toHaveBeenCalledTimes(2);
  });

  it('reads the settings of the instance the caller names, not the first one of the type', async () => {
    h.widgets = [
      { id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'direct' } } },
      { id: 'w2', config: { vm: { usable_csv: 'incus', access: 'sudo' } } },
    ];
    // Without a scope the first instance that has the key wins; with one, only that instance is read.
    expect((await loadDataset('s1', loaded, 'vms', {})).data).toEqual({ backends: 'libvirt', access: 'direct' });
    expect((await loadDataset('s1', loaded, 'vms', {}, { instanceId: 'w2' })).data).toEqual({ backends: 'incus', access: 'sudo' });
  });

  it('falls back to the defaults of the named instance when it has no value for a key', async () => {
    h.widgets = [
      { id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'sudo' } } },
      { id: 'w2', config: { vm: { usable_csv: 'incus' } } },
    ];
    // The second instance says nothing about `access`: it gets the script's default, never the first instance's value.
    expect((await loadDataset('s1', loaded, 'vms', {}, { instanceId: 'w2' })).data).toEqual({ backends: 'incus', access: 'direct' });
  });

  it('refuses an instance that is not on this server instead of answering from another one', async () => {
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'direct' } } }];
    await expect(loadDataset('s1', loaded, 'vms', {}, { instanceId: 'gone' })).rejects.toThrow('not on this server');
  });

  it('still answers a caller that gave every argument, even for an instance that is gone', async () => {
    h.widgets = [];
    // Nothing has to be read, so nothing can be missing: the arguments the caller gave are the whole answer.
    expect((await loadDataset('s1', loaded, 'vms', { backends: 'libvirt', access: 'direct' }, { instanceId: 'gone' })).data)
      .toEqual({ backends: 'libvirt', access: 'direct' });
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
