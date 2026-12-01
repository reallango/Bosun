import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadedSpec } from './execute';
import type { WidgetSpec } from './spec';

const query = vi.fn();
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: (...a: unknown[]) => query(...a), execute: vi.fn() },
  rowsToObjects: (r: { values?: unknown[][]; columns?: string[] }) =>
    (r.values ?? []).map(v => Object.fromEntries((r.columns ?? []).map((c, i) => [c, v[i]]))),
}));

import { loadRuntimeData } from './execute';

const loaded = (spec: Partial<WidgetSpec>): LoadedSpec => ({
  type: 'vm', packageId: 'vm', network: [], credentials: [],
  spec: {
    version: 2,
    scripts: { status: { as: 'service', linux: 'scripts/status.sh', params: {} } },
    data: { source: 'command', as: 'service', command: '', script: 'status', parse: 'json', cacheSec: 30, timeoutSec: 30, permission: 'vm.view' },
    actions: [], view: { type: 'layout', blocks: [] },
    ...spec,
  } as WidgetSpec,
});
const server = { columns: ['id', 'name', 'hostname', 'platform', 'os_type', 'os_version'], values: [['s1', 'Host', 'h', 'linux', null, null]] };

beforeEach(() => { query.mockReset(); });

describe('the web app respects a collector `when`', () => {
  it('does not read or ask for data when the condition is false', async () => {
    query.mockResolvedValue(server);
    const rt = await loadRuntimeData('s1', loaded({ data: { ...loaded({}).spec.data, when: { field: 'config.vm.usable_count', gt: 0 } } as WidgetSpec['data'] }), true, { vm: { usable_count: 0 } }, 'w1');
    expect(rt).toMatchObject({ data: null, pending: false, notCollected: true });
    expect(query).toHaveBeenCalledTimes(1);
    expect(String(query.mock.calls[0][0])).toContain('FROM servers');
  });

  it('reads the widget section when the condition holds', async () => {
    query.mockImplementation(async (sql: string) => {
      if (String(sql).includes('FROM servers')) return server;
      return { values: [[JSON.stringify({ ok: true, data: { checked_at: 'now', backends: [] } }), Date.now()]] };
    });
    const rt = await loadRuntimeData('s1', loaded({ data: { ...loaded({}).spec.data, when: { field: 'config.vm.usable_count', gt: 0 } } as WidgetSpec['data'] }), false, { vm: { usable_count: 1 } }, 'w1');
    expect(rt.data).toEqual({ checked_at: 'now', backends: [] });
    expect(rt.notCollected).toBeUndefined();
    const section = query.mock.calls.map(c => c[1] as unknown[]).flat();
    expect(section).toContain('pkg:vm#w1');
  });

  it('marks the state probe as not collected when its own `when` is false', async () => {
    query.mockResolvedValue(server);
    const spec = loaded({
      data: { ...loaded({}).spec.data, when: { field: 'config.vm.usable_count', gt: 0 } } as WidgetSpec['data'],
      state: { script: 'status', periodSec: 60, initialDelaySec: 0, fields: { 'svc.up': 'boolean' }, when: { field: 'config.vm.usable_count', gt: 0 } },
    });
    const rt = await loadRuntimeData('s1', spec, false, { vm: { usable_count: 0 } }, 'w1');
    expect(rt).toMatchObject({ state: null, notCollected: true });
  });
});
