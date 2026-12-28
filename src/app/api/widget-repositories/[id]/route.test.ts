import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const m = vi.hoisted(() => ({
  get: vi.fn(),
  remove: vi.fn(),
  setToken: vi.fn(),
  audit: vi.fn(),
  admin: vi.fn(),
}));
vi.mock('@/lib/widgets/package-routes', () => ({
  requirePackageAdmin: async () => ({ userId: 'u1' }),
  requestIp: () => '127.0.0.1',
}));
vi.mock('@/lib/auth/middleware', () => ({ requireUserLevel: (...args: unknown[]) => m.admin(...args) }));
vi.mock('@/lib/widgets/repositories', () => ({
  getRepository: m.get, deleteRepository: m.remove, setRepositoryToken: m.setToken,
}));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: m.audit,
  AuditActions: {
    WIDGET_REPOSITORY_DELETE: 'widget_repository.delete',
    WIDGET_REPOSITORY_TOKEN_SET: 'widget_repository.token_set',
    WIDGET_REPOSITORY_TOKEN_REMOVE: 'widget_repository.token_remove',
  },
}));

import { DELETE, PATCH } from './route';

const repo = {
  id: 'r1', name: 'Acme', repo: 'example-org/private-widgets', path: 'widgets', stableRef: 'main', devRef: 'dev',
  builtin: false, hasToken: false, createdBy: 'u1', createdAt: 'x',
};

const patch = (body: Record<string, unknown>) => PATCH(
  new NextRequest('http://localhost/api/widget-repositories/r1', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
  { params: Promise.resolve({ id: 'r1' }) },
);

beforeEach(() => {
  m.get.mockReset().mockResolvedValue(repo);
  m.remove.mockReset().mockResolvedValue(undefined);
  m.setToken.mockReset().mockResolvedValue({ ...repo, hasToken: true });
  m.audit.mockReset().mockResolvedValue(undefined);
  m.admin.mockReset().mockResolvedValue({ userId: 'u1', authType: 'session' });
});

describe('PATCH a widget repository access token', () => {
  it('sets a token and answers with hasToken only, never the value', async () => {
    const res = await patch({ token: 'github_pat_SECRET' });
    expect(res.status).toBe(200);
    expect(m.setToken).toHaveBeenCalledWith('r1', 'github_pat_SECRET');
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain('github_pat_SECRET');
    expect(text).toContain('"hasToken":true');
    const entry = m.audit.mock.calls[0][0];
    expect(entry.action).toBe('widget_repository.token_set');
    expect(JSON.stringify(entry)).not.toContain('github_pat_SECRET');
  });

  it('removes a token with null', async () => {
    m.setToken.mockResolvedValue({ ...repo, hasToken: false });
    const res = await patch({ token: null });
    expect(res.status).toBe(200);
    expect(m.setToken).toHaveBeenCalledWith('r1', null);
    expect(m.audit.mock.calls[0][0].action).toBe('widget_repository.token_remove');
    expect((await res.json()).data.repository.hasToken).toBe(false);
  });

  it('requires a token property, and only a string or null', async () => {
    expect((await patch({})).status).toBe(400);
    expect((await patch({ token: 42 })).status).toBe(400);
    expect(m.setToken).not.toHaveBeenCalled();
  });

  it('is refused to an API key: only a signed-in user may write a token', async () => {
    m.admin.mockResolvedValue(NextResponse.json({ error: { message: 'API keys cannot be used for this endpoint; sign in to the web UI instead', code: 'API_KEY_NOT_ALLOWED' } }, { status: 403 }));
    const res = await patch({ token: 'github_pat_SECRET' });
    expect(res.status).toBe(403);
    expect(m.setToken).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('reports a failure without the token in the response or the audit entry', async () => {
    m.setToken.mockRejectedValue(Object.assign(new Error('Access token must be one line with no spaces or control characters'), { status: 400, code: 'VALIDATION' }));
    const res = await patch({ token: 'ghp_secret value' });
    expect(res.status).toBe(400);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain('ghp_secret');
    const failure = m.audit.mock.calls.find(([entry]) => entry.status === 'failure')![0];
    expect(JSON.stringify(failure)).not.toContain('ghp_secret');
  });
});

describe('DELETE a widget repository', () => {
  it('removes it and audits the removal', async () => {
    const res = await DELETE(
      new NextRequest('http://localhost/api/widget-repositories/r1', { method: 'DELETE' }),
      { params: Promise.resolve({ id: 'r1' }) },
    );
    expect(res.status).toBe(200);
    expect(m.remove).toHaveBeenCalledWith('r1');
    expect(m.audit.mock.calls[0][0]).toMatchObject({ action: 'widget_repository.delete', status: 'success' });
    expect((await res.json()).data.removed).toBe('r1');
  });
});
