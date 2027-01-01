import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  stored: { data: [{ name: 'a', container: 'c1' }, { name: 'b', container: 'c2' }], collectedAt: '2026-01-01T00:00:00.000Z' },
  loadDataset: vi.fn(async () => ({ data: [{ name: 'a', container: 'c1' }, { name: 'b', container: 'c2' }], collectedAt: '2026-01-01T00:00:00.000Z' })),
  storeDataset: vi.fn(async () => undefined),
  resolveDatasetArgs: vi.fn(async (_serverId: string, _loaded: unknown, _datasetId: string, args: unknown) => args),
}));

vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'operator' }), clientIp: () => '127.0.0.1' }));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/permissions/effective', () => ({ serverVisible: async () => true }));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async () => ({
    type: 'docker', packageId: 'docker',
    spec: { version: 2, data: {}, scripts: { list: { params: {} } }, datasets: { containers: { script: 'list', cacheSec: 0, permission: 'docker.containers.view', resources: { container: 'container' } } } },
  }),
  loadDataset: h.loadDataset,
  resolveDatasetArgs: h.resolveDatasetArgs,
  RuntimeError: class RuntimeError extends Error {},
}));
vi.mock('@/lib/widgets/runtime/script-run', () => ({ validateParamValues: (_params: unknown, args: unknown) => args }));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({
  viewFilter: async () => (row: { container: string }) => row.container === 'c1',
  filterRows: (rows: { container: string }[], _fields: unknown, keep: (row: { container: string }) => boolean) => rows.filter(keep),
  resolveTarget: async () => null,
  TargetError: class TargetError extends Error {},
}));
vi.mock('@/lib/widgets/runtime/dataset-secrets', () => ({
  takeReveal: (args: unknown) => ({ args: (args ?? {}) as Record<string, unknown>, reveal: false }),
  revealAllowed: () => true,
  sealForViewer: (data: unknown) => data,
  auditReveal: async () => undefined,
  targetName: () => '',
}));
vi.mock('@/lib/widgets/runtime/dataset-cache', () => ({
  datasetCacheKey: () => 'key',
  readStoredDataset: async () => h.stored,
  storeDataset: h.storeDataset,
}));

import { GET, POST } from './route';

const params = { params: Promise.resolve({ serverId: 's1', widgetType: 'docker', datasetId: 'containers' }) };

beforeEach(() => { h.loadDataset.mockClear(); h.storeDataset.mockClear(); });

describe('screen dataset cache', () => {
  it('filters a stored result with the same per-user row filter as a live load', async () => {
    const res = await GET(new NextRequest('https://bosun.test/api/servers/s1/widget-datasets/docker/containers?args=%7B%7D'), params);
    expect(res.status).toBe(200);
    // A stored read is a database read; it must not claim host collection time.
    expect(res.headers.get('Server-Timing')).toMatch(/db;dur=/);
    expect(res.headers.get('Server-Timing')).not.toMatch(/host;dur=/);
    const body = await res.json();
    expect(body.data.data).toEqual([{ name: 'a', container: 'c1' }]);
    expect(h.loadDataset).not.toHaveBeenCalled();
  });

  it('asks the runtime to bypass its cache for a fresh reload', async () => {
    const res = await POST(new NextRequest('https://bosun.test/api/servers/s1/widget-datasets/docker/containers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args: {}, fresh: true }),
    }), params);
    expect(res.status).toBe(200);
    expect(h.loadDataset).toHaveBeenCalledWith('s1', expect.anything(), 'containers', {}, { fresh: true, resolved: true });
  });

  it('reads the arguments of the widget instance the caller names', async () => {
    h.resolveDatasetArgs.mockClear();
    await POST(new NextRequest('https://bosun.test/api/servers/s1/widget-datasets/docker/containers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args: {}, widget_id: ' w2 ' }),
    }), params);
    // A screen opened from the second widget of a type must not read the first widget's settings.
    expect(h.resolveDatasetArgs).toHaveBeenCalledWith('s1', expect.anything(), 'containers', {}, { instanceId: 'w2' });
    h.resolveDatasetArgs.mockClear();
    await GET(new NextRequest('https://bosun.test/api/servers/s1/widget-datasets/docker/containers?args=%7B%7D&widget_id=w3'), params);
    expect(h.resolveDatasetArgs).toHaveBeenCalledWith('s1', expect.anything(), 'containers', {}, { instanceId: 'w3' });
  });

  it('reads no instance scope when the caller names none', async () => {
    h.resolveDatasetArgs.mockClear();
    await POST(new NextRequest('https://bosun.test/api/servers/s1/widget-datasets/docker/containers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args: {} }),
    }), params);
    expect(h.resolveDatasetArgs).toHaveBeenCalledWith('s1', expect.anything(), 'containers', {}, { instanceId: null });
  });

  it('stores the unfiltered result, never the caller-filtered copy', async () => {
    const res = await POST(new NextRequest('https://bosun.test/api/servers/s1/widget-datasets/docker/containers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args: {} }),
    }), params);
    expect(res.status).toBe(200);
    // A live load collects from the host, so its time is labelled host, not db.
    expect(res.headers.get('Server-Timing')).toMatch(/host;dur=/);
    expect(h.storeDataset).toHaveBeenCalledWith(expect.objectContaining({ data: h.stored.data }));
    const body = await res.json();
    expect(body.data.data).toEqual([{ name: 'a', container: 'c1' }]);
  });
});
