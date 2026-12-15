import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  loadDataset: vi.fn(async () => ({
    data: { Config: { Env: ['TZ=UTC', 'API_TOKEN=abc'] }, name: 'web' },
    collectedAt: '2026-01-01T00:00:00.000Z',
  })),
  storeDataset: vi.fn(async (_input: unknown) => undefined),
  readStoredDataset: vi.fn(async () => null),
}));

vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'test-master-key' }));
vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'operator' }), clientIp: () => '127.0.0.1' }));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null, hasPermission: async () => true }));
vi.mock('@/lib/permissions/effective', () => ({ serverVisible: async () => true }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: vi.fn(), AuditActions: { WIDGET_SECRETS_REVEAL: 'widget.secrets.reveal' } }));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async () => ({
    type: 'docker', packageId: 'docker',
    spec: {
      version: 2, data: {}, actions: [],
      scripts: { inspect: { params: { container: { type: 'string' } } } },
      datasets: { inspect: { script: 'inspect', cacheSec: 0, permission: 'docker.manage', target: { kind: 'container', param: 'container' } } },
    },
  }),
  loadDataset: h.loadDataset,
  resolveDatasetArgs: async (_serverId: string, _loaded: unknown, _datasetId: string, args: unknown) => args,
  RuntimeError: class RuntimeError extends Error {},
}));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({
  viewFilter: async () => 'all',
  filterRows: (rows: unknown) => rows,
  resolveTarget: async () => ({ kind: 'container', name: 'c1' }),
  TargetError: class TargetError extends Error {},
}));
vi.mock('@/lib/widgets/runtime/dataset-cache', () => ({
  datasetCacheKey: () => 'key',
  readStoredDataset: h.readStoredDataset,
  storeDataset: h.storeDataset,
}));

import { GET, POST } from './route';

const params = { params: Promise.resolve({ serverId: 's1', widgetType: 'docker', datasetId: 'inspect' }) };

beforeEach(() => { h.loadDataset.mockClear(); h.storeDataset.mockClear(); h.readStoredDataset.mockClear(); });

describe('the screen dataset cache keeps secrets sealed', () => {
  it('stores and returns sealed placeholders, never the raw secret value', async () => {
    const res = await POST(new NextRequest('https://bosun.test/api/servers/s1/widget-datasets/docker/inspect', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args: { container: 'c1' } }),
    }), params);
    expect(res.status).toBe(200);

    const stored = h.storeDataset.mock.calls[0][0] as { data: unknown };
    const storedJson = JSON.stringify(stored.data);
    expect(storedJson).toContain('bosun-sealed:');
    expect(storedJson).not.toContain('abc');
    expect(storedJson).toContain('TZ=UTC');

    const body = await res.json();
    expect(JSON.stringify(body.data.data)).toContain('bosun-sealed:');
    expect(JSON.stringify(body.data.data)).not.toContain('abc');
  });

  it('does not serve a stored result when the caller asks to reveal secrets', async () => {
    const args = encodeURIComponent(JSON.stringify({ container: 'c1', reveal_secrets: true }));
    const res = await GET(new NextRequest(`https://bosun.test/api/servers/s1/widget-datasets/docker/inspect?args=${args}`), params);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: 'NOT_CACHED' } });
    expect(h.readStoredDataset).not.toHaveBeenCalled();
    expect(h.loadDataset).not.toHaveBeenCalled();
  });
});
