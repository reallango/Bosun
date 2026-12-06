import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  role: 'admin' as 'admin' | 'viewer',
  config: {} as Record<string, string | null>,
  writes: [] as [string, string][],
  audit: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'admin', role: h.role }),
  requireRole: (auth: { role: string }, role: string) => (auth.role === role
    ? null
    : NextResponse.json({ error: { message: 'Forbidden', code: 'FORBIDDEN' } }, { status: 403 })),
}));
vi.mock('@/lib/db/migrations', () => ({
  getConfig: async (key: string) => h.config[key] ?? null,
  setConfig: async (key: string, value: string) => {
    h.writes.push([key, value]);
    h.config[key] = value;
  },
}));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async (entry: Record<string, unknown>) => { h.audit.push(entry); },
  AuditActions: { CONFIG_UPDATE: 'config.update' },
}));

import { GET, PUT } from './route';

const request = (method: string, body?: unknown) => new NextRequest('https://bosun.test/api/os-packages/provisioning-mode', {
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

beforeEach(() => {
  h.role = 'admin';
  h.config = {};
  h.writes = [];
  h.audit = [];
});

describe('/api/os-packages/provisioning-mode', () => {
  it('defaults to legacy and is admin only', async () => {
    const res = await GET(request('GET'));
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ mode: 'legacy', modes: ['legacy', 'package'] });

    h.role = 'viewer';
    expect((await GET(request('GET'))).status).toBe(403);
    expect((await PUT(request('PUT', { mode: 'package' }))).status).toBe(403);
  });

  it('stores a valid mode and audits the change', async () => {
    const res = await PUT(request('PUT', { mode: 'package' }));
    expect(res.status).toBe(200);
    expect((await res.json()).data.mode).toBe('package');
    expect(h.writes).toEqual([['os.provisioning_mode', 'package']]);
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0].action).toBe('config.update');
    expect(h.audit[0].details).toContain('legacy -> package');

    expect((await GET(request('GET'))).status).toBe(200);
  });

  it('rejects an invalid mode', async () => {
    const res = await PUT(request('PUT', { mode: 'shadow' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('INVALID_VALUE');
    expect(h.writes).toEqual([]);
  });
});
