import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  /** Every widget of the type on the server: `{ id, config }`, oldest first. */
  widgets: [] as { id: string; config: Record<string, unknown> }[],
  run: vi.fn(async (_serverId: string, command: string) => {
    const m = /BOSUN_PARAMS='([^']*)'/.exec(command);
    return { stdout: JSON.stringify(m ? JSON.parse(m[1]) : {}), stderr: '', exitCode: 0, timedOut: false };
  }),
}));

vi.mock('@/lib/db/rqlite-client', () => {
  class FakeClient {
    async query(sql: string, params: unknown[] = []) {
      if (/FROM servers/.test(sql)) return { values: [['s1', 'linux']] };
      if (/FROM widgets/.test(sql)) {
        // The instance scope adds `AND id = ?`: the fake honours it, exactly as the row query would.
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
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'direct' } } }];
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

  it('fills the arguments from the widget instance the caller names, not the first one of the type', async () => {
    h.widgets = [
      { id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'direct' } } },
      { id: 'w2', config: { vm: { usable_csv: 'vbox', access: 'sudo' } } },
    ];
    await invalidateDatasets('vm', null);
    h.run.mockClear();
    const first = await callWidgetDataset(ctx, tool, { server_id: 's1' }, deps());
    const second = await callWidgetDataset(ctx, tool, { server_id: 's1', widget_id: 'w2' }, deps());
    expect(first.structuredContent?.data).toEqual({ backends: 'libvirt', access: 'direct' });
    // The second widget's screen must read the second widget's settings, even though the first one comes first.
    expect(second.structuredContent?.data).toEqual({ backends: 'vbox', access: 'sudo' });
  });

  it('never sends widget_id to the script as a parameter', async () => {
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'direct' } } }];
    await invalidateDatasets('vm', null);
    h.run.mockClear();
    await callWidgetDataset(ctx, tool, { server_id: 's1', widget_id: 'w1' }, deps());
    const command = h.run.mock.calls[0][1] as string;
    expect(command).not.toContain('widget_id');
  });

  it('refuses a widget that is not on this server instead of answering from another one', async () => {
    h.widgets = [{ id: 'w1', config: { vm: { usable_csv: 'libvirt', access: 'direct' } } }];
    await invalidateDatasets('vm', null);
    // The MCP server turns a thrown runtime error into an error result; the caller must not get another widget's data.
    await expect(callWidgetDataset(ctx, tool, { server_id: 's1', widget_id: 'other-server-widget' }, deps()))
      .rejects.toThrow('not on this server');
  });
});
