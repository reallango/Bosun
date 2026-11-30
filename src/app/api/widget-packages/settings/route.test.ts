import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({
  select: vi.fn(),
  selected: vi.fn(),
  config: {} as Record<string, string>,
  audit: vi.fn(),
}));
vi.mock('@/lib/widgets/package-routes', () => ({
  requirePackageAdmin: async () => ({ userId: 'u1' }),
  requestIp: () => '127.0.0.1',
  configuredRef: async () => m.config['widgets.source_ref'] || 'main',
}));
vi.mock('@/lib/widgets/repositories', () => ({
  selectRepository: m.select,
  selectedRepository: m.selected,
}));
vi.mock('@/lib/db/migrations', () => ({ setConfig: async (key: string, value: string) => { m.config[key] = value; } }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: m.audit, AuditActions: { WIDGET_PACKAGE_SETTINGS: 'widget_package.settings' } }));

import { PUT } from './route';

const repo = { id: 'r1', name: 'Acme', repo: 'acme/widgets', path: 'packages', stableRef: 'release', devRef: 'next', builtin: false, createdBy: 'u1', createdAt: 'x' };

beforeEach(() => {
  m.config = {};
  m.select.mockReset().mockResolvedValue(repo);
  m.selected.mockReset().mockResolvedValue(repo);
  m.audit.mockReset().mockResolvedValue(undefined);
});

const put = (body: unknown) => PUT(new NextRequest('http://localhost/api/widget-packages/settings', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

describe('PUT /api/widget-packages/settings', () => {
  it('selects a repository and starts on its stable branch', async () => {
    const res = await put({ repo_id: 'r1' });
    expect(res.status).toBe(200);
    expect(m.select).toHaveBeenCalledWith('r1');
    expect(m.config['widgets.source_ref']).toBe('release');
    expect(await res.json()).toEqual({ data: { repository: repo, ref: 'release' } });
  });

  it('accepts a safe custom branch but refuses an unsafe one', async () => {
    m.selected.mockResolvedValue(repo);
    expect((await put({ ref: 'release/next' })).status).toBe(200);
    expect(m.config['widgets.source_ref']).toBe('release/next');
    const bad = await put({ ref: '../main' });
    expect(bad.status).toBe(400);
    expect(m.config['widgets.source_ref']).toBe('release/next');
  });

  it('requires repo_id or ref', async () => {
    const res = await put({});
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe('repo_id or ref required');
  });
});
