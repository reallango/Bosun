import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  audit: vi.fn(),
  auth: { userId: 'u1', authType: 'session' } as Record<string, unknown>,
}));
vi.mock('@/lib/widgets/package-routes', () => ({
  requirePackageAdmin: async () => m.auth,
  requestIp: () => '127.0.0.1',
}));
vi.mock('@/lib/widgets/repositories', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/widgets/repositories')>();
  return { ...actual, listRepositories: m.list, createRepository: m.create };
});
vi.mock('@/lib/audit/logger', () => ({
  logAudit: m.audit,
  AuditActions: {
    WIDGET_REPOSITORY_CREATE: 'widget_repository.create',
  },
}));

import { GET, POST } from './route';

const repo = {
  id: 'r1', name: 'Acme', repo: 'acme/widgets', path: 'packages', stableRef: 'main', devRef: 'dev',
  builtin: false, hasToken: false, createdBy: 'u1', createdAt: 'x',
};

const post = (body: Record<string, unknown>) => POST(new NextRequest('http://localhost/api/widget-repositories', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

beforeEach(() => {
  m.list.mockReset().mockResolvedValue([repo]);
  m.create.mockReset().mockResolvedValue(repo);
  m.audit.mockReset().mockResolvedValue(undefined);
  m.auth = { userId: 'u1', authType: 'session' };
});

describe('widget repository REST API', () => {
  it('lists repositories', async () => {
    const res = await GET(new NextRequest('http://localhost/api/widget-repositories'));
    expect(res.status).toBe(200);
    expect((await res.json()).data.repositories).toEqual([repo]);
  });

  it('accepts snake_case and camelCase fields and audits the add', async () => {
    const res = await post({ name: 'Acme', repo: 'acme/widgets', path: 'packages', stable_ref: 'stable', devRef: 'next' });
    expect(res.status).toBe(201);
    expect(m.create).toHaveBeenCalledWith({ name: 'Acme', repo: 'acme/widgets', path: 'packages', stableRef: 'stable', devRef: 'next' }, 'u1', null);
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'widget_repository.create', status: 'success' }));
  });

  it('returns the validation error from the repository layer', async () => {
    m.create.mockRejectedValue(Object.assign(new Error('Path must be relative'), { status: 400, code: 'VALIDATION' }));
    const res = await post({ repo: 'acme/widgets', path: '/bad' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { message: 'Path must be relative', code: 'VALIDATION' } });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }));
  });

  it('passes an optional token through and never returns it (only hasToken)', async () => {
    m.create.mockResolvedValue({ ...repo, hasToken: true });
    const res = await post({ repo: 'acme/widgets', token: 'github_pat_SECRET' });
    expect(res.status).toBe(201);
    expect(m.create).toHaveBeenCalledWith(expect.anything(), 'u1', 'github_pat_SECRET');
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain('github_pat_SECRET');
    expect(text).not.toContain('token_enc');
    expect(text).toContain('"hasToken":true');
    const success = m.audit.mock.calls.find(([entry]) => entry.status === 'success')![0];
    expect(JSON.stringify(success)).not.toContain('github_pat_SECRET');
    expect(success.details).toContain('access token set');
  });

  it('refuses a token from an API key, even a Full access one', async () => {
    m.auth = { userId: 'apikey:1', authType: 'api_key' };
    const res = await post({ repo: 'acme/widgets', token: 'github_pat_SECRET' });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('API_KEY_NOT_ALLOWED');
    expect(m.create).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('lets an API key add a public repository just as before', async () => {
    m.auth = { userId: 'apikey:1', authType: 'api_key' };
    const res = await post({ repo: 'acme/widgets' });
    expect(res.status).toBe(201);
    expect(m.create).toHaveBeenCalledWith(expect.anything(), 'apikey:1', null);
  });

  it('never echoes an invalid token in the error or the audit entry', async () => {
    m.create.mockRejectedValue(Object.assign(
      new Error('Access token must be one line with no spaces or control characters'), { status: 400, code: 'VALIDATION' },
    ));
    const res = await post({ repo: 'acme/widgets', token: 'ghp_secret value' });
    expect(res.status).toBe(400);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain('ghp_secret');
    const failure = m.audit.mock.calls.find(([entry]) => entry.status === 'failure')![0];
    expect(JSON.stringify(failure)).not.toContain('ghp_secret');
  });
});
