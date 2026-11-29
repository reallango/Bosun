import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  audit: vi.fn(),
}));
vi.mock('@/lib/widgets/package-routes', () => ({
  requirePackageAdmin: async () => ({ userId: 'u1' }),
  requestIp: () => '127.0.0.1',
}));
vi.mock('@/lib/widgets/repositories', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/widgets/repositories')>();
  return { ...actual, listRepositories: m.list, createRepository: m.create };
});
vi.mock('@/lib/audit/logger', () => ({
  logAudit: m.audit,
  AuditActions: { WIDGET_REPOSITORY_CREATE: 'widget_repository.create' },
}));

import { GET, POST } from './route';

const repo = { id: 'r1', name: 'Acme', repo: 'acme/widgets', path: 'packages', stableRef: 'main', devRef: 'dev', builtin: false, createdBy: 'u1', createdAt: 'x' };

beforeEach(() => {
  m.list.mockReset().mockResolvedValue([repo]);
  m.create.mockReset().mockResolvedValue(repo);
  m.audit.mockReset().mockResolvedValue(undefined);
});

describe('widget repository REST API', () => {
  it('lists repositories', async () => {
    const res = await GET(new NextRequest('http://localhost/api/widget-repositories'));
    expect(res.status).toBe(200);
    expect((await res.json()).data.repositories).toEqual([repo]);
  });

  it('accepts snake_case and camelCase fields and audits the add', async () => {
    const res = await POST(new NextRequest('http://localhost/api/widget-repositories', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Acme', repo: 'acme/widgets', path: 'packages', stable_ref: 'stable', devRef: 'next' }),
    }));
    expect(res.status).toBe(201);
    expect(m.create).toHaveBeenCalledWith({ name: 'Acme', repo: 'acme/widgets', path: 'packages', stableRef: 'stable', devRef: 'next' }, 'u1');
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'widget_repository.create', status: 'success' }));
  });

  it('returns the validation error from the repository layer', async () => {
    m.create.mockRejectedValue(Object.assign(new Error('Path must be relative'), { status: 400, code: 'VALIDATION' }));
    const res = await POST(new NextRequest('http://localhost/api/widget-repositories', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo: 'acme/widgets', path: '/bad' }),
    }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { message: 'Path must be relative', code: 'VALIDATION' } });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }));
  });
});
