import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  readStoredDatasets: vi.fn<(keys: string[]) => Promise<Map<string, { data: unknown; collectedAt: string }>>>(async () => new Map()),
  resolveDatasetArgs: vi.fn(async (_serverId: string, _loaded: unknown, _datasetId: string, args: unknown) => args),
  view: 'limited' as 'limited' | 'all' | null,
  permitted: true,
  stored: {
    containers: { data: [{ name: 'a', container: 'c1', token: 'abc' }, { name: 'b', container: 'c2', token: 'def' }], collectedAt: '2026-01-01T00:00:00.000Z' },
    inspect: { data: { name: 'a', token: 'abc' }, collectedAt: '2026-01-02T00:00:00.000Z' },
  } as Record<string, { data: unknown; collectedAt: string }>,
}));

vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'test-master-key' }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: vi.fn(), AuditActions: { WIDGET_SECRETS_REVEAL: 'widget.secrets.reveal' } }));
vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'operator' }) }));
vi.mock('@/lib/permissions/authorize', () => ({ hasPermission: async () => h.permitted }));
vi.mock('@/lib/permissions/effective', () => ({ serverVisible: async () => true }));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadServer: async () => ({ id: 's1', platform: 'linux' }),
  loadWidgetSpec: async () => ({
    type: 'docker', packageId: 'docker',
    spec: {
      version: 2, data: {}, actions: [],
      scripts: {
        list: { params: {} },
        inspect: { params: { container: { type: 'string' } } },
      },
      datasets: {
        containers: { script: 'list', cacheSec: 0, permission: 'docker.containers.view', resources: { container: 'container' } },
        inspect: { script: 'inspect', cacheSec: 0, permission: 'docker.manage', target: { kind: 'container', param: 'container' } },
      },
    },
  }),
  RuntimeError: class RuntimeError extends Error {
    status: number; code: string;
    constructor(message: string, status = 400, code = 'RUNTIME_ERROR') { super(message); this.status = status; this.code = code; }
  },
  // The same resolution the live load runs: here it only has to hand the arguments back, and be observable.
  resolveDatasetArgs: h.resolveDatasetArgs,
}));
vi.mock('@/lib/widgets/runtime/script-run', () => ({ validateParamValues: (_params: unknown, args: unknown) => args }));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({
  viewFilter: async () => (h.view === 'limited' ? (row: { container: string }) => row.container === 'c1' : h.view),
  filterRows: (rows: { container: string }[], _fields: unknown, keep: (row: { container: string }) => boolean) => rows.filter(keep),
  resolveTarget: async () => ({ kind: 'container', name: 'c1' }),
  TargetError: class TargetError extends Error { status = 400; code = 'INVALID_TARGET'; },
}));
vi.mock('@/lib/widgets/runtime/dataset-cache', () => ({
  datasetCacheKey: (_server: string, _type: string, dataset: string) => `key:${dataset}`,
  readStoredDatasets: h.readStoredDatasets,
}));

import { POST } from './route';

const params = { params: Promise.resolve({ serverId: 's1', widgetType: 'docker' }) };

const request = (entries: unknown) => new NextRequest('https://bosun.test/api/servers/s1/widget-datasets/docker/stored', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries }),
});

beforeEach(() => {
  h.readStoredDatasets.mockClear();
  h.view = 'limited';
  h.permitted = true;
  h.readStoredDatasets.mockImplementation(async (keys: string[]) => new Map(keys.filter(k => k in { 'key:containers': 1, 'key:inspect': 1 }).map(k => {
    const dataset = k.slice('key:'.length);
    return [k, h.stored[dataset]];
  })));
});

describe('POST /widget-datasets/:type/stored', () => {
  it('reads every stored row in one query and returns each alias', async () => {
    const res = await POST(request([
      { alias: 'c', dataset: 'containers', args: {} },
      { alias: 'i', dataset: 'inspect', args: { container: 'c1' } },
    ]), params);
    expect(res.status).toBe(200);
    expect(h.readStoredDatasets).toHaveBeenCalledTimes(1);
    expect(h.readStoredDatasets.mock.calls[0][0]).toEqual(['key:containers', 'key:inspect']);
    const body = await res.json();
    expect(Object.keys(body.data.datasets)).toEqual(['c', 'i']);
    expect(body.data.datasets.c.collectedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(body.data.errors).toEqual({});
  });

  it('filters and seals each result the same way the single GET does', async () => {
    const res = await POST(request([{ alias: 'c', dataset: 'containers', args: {} }]), params);
    const body = await res.json();
    const rows = body.data.datasets.c.data as { name: string; container: string; token: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].container).toBe('c1');
    expect(rows[0].token).toContain('bosun-sealed:');
    expect(JSON.stringify(rows)).not.toContain('abc');
  });

  it('leaves out a dataset with no stored row, so the screen loads it live', async () => {
    h.readStoredDatasets.mockImplementation(async () => new Map());
    const res = await POST(request([{ alias: 'c', dataset: 'containers', args: {} }]), params);
    const body = await res.json();
    expect(body.data.datasets).toEqual({});
    expect(body.data.errors).toEqual({});
  });

  it('reports a dataset the caller may not read instead of returning it', async () => {
    h.view = null;
    const res = await POST(request([{ alias: 'c', dataset: 'containers', args: {} }]), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.datasets).toEqual({});
    expect(body.data.errors.c).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('resolves an entry for the widget instance the screen was opened from', async () => {
    h.resolveDatasetArgs.mockClear();
    await POST(request([{ alias: 'c', dataset: 'containers', args: {}, widget_id: 'w2' }]), params);
    expect(h.resolveDatasetArgs).toHaveBeenCalledWith('s1', expect.anything(), 'containers', {}, { instanceId: 'w2' });
  });

  it('refuses an entry whose widget_id is not a string', async () => {
    const res = await POST(request([{ alias: 'c', dataset: 'containers', args: {}, widget_id: 7 }]), params);
    expect(res.status).toBe(400);
  });

  it('does not serve a stored copy when the caller asks to reveal secrets', async () => {
    const res = await POST(request([{ alias: 'i', dataset: 'inspect', args: { container: 'c1', reveal_secrets: true } }]), params);
    const body = await res.json();
    expect(body.data.errors.i).toMatchObject({ code: 'NOT_CACHED' });
    expect(h.readStoredDatasets).not.toHaveBeenCalled();
  });

  it('reports an unknown dataset', async () => {
    const res = await POST(request([{ alias: 'x', dataset: 'nope', args: {} }]), params);
    const body = await res.json();
    expect(body.data.errors.x).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a body that is not a list of entries', async () => {
    const res = await POST(request([{ alias: '', dataset: 'containers' }]), params);
    expect(res.status).toBe(400);
  });

  it('adds Server-Timing headers for auth, db and seal', async () => {
    const res = await POST(request([{ alias: 'c', dataset: 'containers', args: {} }]), params);
    expect(res.headers.get('Server-Timing')).toMatch(/auth;dur=.*db;dur=.*seal;dur=/);
  });
});
