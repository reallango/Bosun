import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  permissions: new Set<string>(),
  audits: [] as Array<{ action: string; status: string; details?: string }>,
  loadDataset: vi.fn(async () => ({ data: { path: '/boot', items: [{ name: 'go', kind: 'file' }] }, collectedAt: '2026-01-01T00:00:00.000Z' })),
}));

vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'admin' }), clientIp: () => '127.0.0.1' }));
vi.mock('@/lib/permissions/authorize', () => ({
  requirePermission: async () => null,
  hasPermission: async (_auth: unknown, permission: string) => h.permissions.has(permission),
}));
vi.mock('@/lib/permissions/effective', () => ({ serverVisible: async () => true }));
vi.mock('@/lib/audit/logger', () => ({
  AuditActions: { WIDGET_DATASET: 'widget.dataset' },
  logAudit: async (entry: { action: string; status: string; details?: string }) => { h.audits.push(entry); },
}));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async () => ({
    type: 'files', packageId: 'files',
    spec: {
      version: 2, data: {}, scripts: { list_boot: { params: {} }, read_boot: { params: {} }, list: { params: {} } },
      datasets: {
        list_boot: { script: 'list_boot', cacheSec: 0, permission: 'files.boot' },
        read_boot: { script: 'read_boot', cacheSec: 0, permission: 'files.boot' },
        list: { script: 'list', cacheSec: 0, permission: 'files.view' },
      },
    },
  }),
  loadDataset: h.loadDataset,
  resolveDatasetArgs: async (_serverId: string, _loaded: unknown, _datasetId: string, args: unknown) => args,
  RuntimeError: class RuntimeError extends Error {},
}));
vi.mock('@/lib/widgets/runtime/script-run', () => ({ validateParamValues: (_params: unknown, args: unknown) => args }));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({
  viewFilter: async (_auth: unknown, permission: string) => (h.permissions.has(permission) ? 'all' : null),
  filterRows: (rows: unknown[]) => rows,
  resolveTarget: async () => null,
  TargetError: class TargetError extends Error {},
}));
vi.mock('@/lib/widgets/runtime/dataset-secrets', () => ({
  takeReveal: (args: unknown) => ({ args: (args ?? {}) as Record<string, unknown>, reveal: false }),
  revealAllowed: () => false,
  sealForViewer: (data: unknown) => data,
  auditReveal: async () => undefined,
  targetName: () => '',
}));
vi.mock('@/lib/widgets/runtime/dataset-cache', () => ({
  datasetCacheKey: () => 'key',
  readStoredDataset: async () => null,
  storeDataset: async () => undefined,
}));

import { POST } from './route';

const call = (datasetId: string) => POST(
  new NextRequest(`https://bosun.test/api/servers/s1/widget-datasets/files/${datasetId}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ args: { path: '/boot' } }),
  }),
  { params: Promise.resolve({ serverId: 's1', widgetType: 'files', datasetId }) },
);

beforeEach(() => { h.permissions.clear(); h.audits = []; h.loadDataset.mockClear(); });

describe('reading the Unraid flash drive through a dataset', () => {
  it('refuses list_boot without files.boot and audits the refusal', async () => {
    const res = await call('list_boot');
    expect(res.status).toBe(403);
    expect(h.loadDataset).not.toHaveBeenCalled();
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({ action: 'widget.dataset', status: 'failure' });
    expect(h.audits[0].details).toContain('list_boot');
    expect(h.audits[0].details).toContain('files.boot');
  });

  it('refuses list_boot with files.boot but without the ordinary listing permission', async () => {
    h.permissions.add('files.boot');
    const res = await call('list_boot');
    expect(res.status).toBe(403);
    expect(h.loadDataset).not.toHaveBeenCalled();
    expect(h.audits[0].details).toContain('files.view');
  });

  it('lists /boot with both permissions and audits the path', async () => {
    h.permissions.add('files.boot'); h.permissions.add('files.view');
    const res = await call('list_boot');
    expect(res.status).toBe(200);
    expect(h.loadDataset).toHaveBeenCalledWith('s1', expect.anything(), 'list_boot', { path: '/boot' }, { fresh: false, resolved: true });
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({ status: 'success' });
    expect(h.audits[0].details).toContain('/boot');
  });

  it('reads a file with files.boot and files.read', async () => {
    h.permissions.add('files.boot'); h.permissions.add('files.read');
    expect((await call('read_boot')).status).toBe(200);
    h.permissions.delete('files.read');
    expect((await call('read_boot')).status).toBe(403);
    expect(h.audits.at(-1)?.details).toContain('files.read');
  });

  it('does not audit an ordinary listing', async () => {
    h.permissions.add('files.view');
    expect((await call('list')).status).toBe(200);
    expect(h.audits).toHaveLength(0);
  });
});
