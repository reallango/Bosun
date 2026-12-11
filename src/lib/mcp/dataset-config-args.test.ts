import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  configs: [] as Record<string, unknown>[],
  run: vi.fn(async (_serverId: string, command: string) => {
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

import { callWidgetDataset, type WidgetDeps } from './actions';
import type { CatalogTool } from './types';
import { invalidateDatasets, loadDataset, type LoadedSpec } from '@/lib/widgets/runtime/execute';

const params = {
  backends: { type: 'string' as const, maxLength: 64, pattern: '^[a-z,]*$', default: 'none' },
  access: { type: 'string' as const, values: ['direct', 'sudo'], maxLength: 16, default: 'direct' },
};
const spec = {
  version: 2,
  scripts: { vms: { as: 'service', timeoutSec: 10, linux: 'scripts/vms.sh', params } },
  datasets: { vms: { script: 'vms', cacheSec: 30, permission: 'vm.view', args: { backends: 'config.vm.usable_csv', access: 'config.vm.access' } } },
  actions: [], view: { type: 'layout', blocks: [] },
};
const loaded = { type: 'vm', packageId: 'vm', spec, network: [], credentials: [] } as unknown as LoadedSpec;
const tool = {
  kind: 'dataset', name: 'vm__vms', description: '', inputSchema: { type: 'object', properties: {} },
  widgetType: 'vm', datasetId: 'vms', widgetDisplayName: 'Virtual Machines', permissionLabel: 'See virtual machines',
} as CatalogTool;
const ctx = { auth: { userId: 'u1', username: 'uma', role: 'user' }, ip: '127.0.0.1' };

function deps(): WidgetDeps {
  return {
    loadWidgetSpec: async () => loaded,
    serverVisible: async () => true,
    requirePermission: async () => null,
    viewFilter: async () => 'all',
    loadDataset,
    filterRows: (data: unknown) => data,
    sealForViewer: (data: unknown) => data,
    auditReveal: async () => undefined,
    resolveTarget: async () => ({ kind: 'server', name: 's1' }),
  } as unknown as WidgetDeps;
}

describe('MCP dataset tools read the stored scan arguments', () => {
  beforeEach(async () => {
    h.configs = [{ vm: { usable_csv: 'libvirt', access: 'direct' } }];
    h.run.mockClear();
    await invalidateDatasets('vm', null);
  });

  it('returns the same rows without arguments as with the stored backends', async () => {
    const plain = await callWidgetDataset(ctx, tool, { server_id: 's1' }, deps());
    const explicit = await callWidgetDataset(ctx, tool, { server_id: 's1', backends: 'libvirt', access: 'direct' }, deps());
    expect(plain.isError).toBeUndefined();
    expect(explicit.isError).toBeUndefined();
    expect(plain.structuredContent?.data).toEqual({ backends: 'libvirt', access: 'direct' });
    expect(plain.structuredContent?.data).toEqual(explicit.structuredContent?.data);
    expect(plain.content[0].text).toBe(explicit.content[0].text);
  });
});
