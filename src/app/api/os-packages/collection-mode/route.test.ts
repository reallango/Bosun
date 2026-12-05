import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ role: 'admin', stored: null as string | null, writes: [] as Array<[string, string]>, audits: [] as unknown[] }));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'user', role: state.role }),
  requireRole: (auth: { role: string }, role: string) => (auth.role === role ? null : new Response('forbidden', { status: 403 })),
}));

vi.mock('@/lib/db/migrations', () => ({
  getConfig: async () => state.stored,
  setConfig: async (key: string, value: string) => { state.stored = value; state.writes.push([key, value]); },
}));

vi.mock('@/lib/audit/logger', () => ({
  AuditActions: { CONFIG_UPDATE: 'config.update' },
  logAudit: async (entry: unknown) => { state.audits.push(entry); },
}));

import { GET, PUT } from './route';

const request = (method = 'GET', body?: unknown) => new NextRequest('https://bosun.test/api/os-packages/collection-mode', {
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
});

beforeEach(() => {
  state.role = 'admin';
  state.stored = null;
  state.writes = [];
  state.audits = [];
});

describe('GET/PUT /api/os-packages/collection-mode', () => {
  it('returns legacy by default', async () => {
    const res = await GET(request());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ mode: 'legacy', stored: null, unknown: false, modes: ['legacy', 'shadow', 'package'] });
    expect(body.data.description).toMatch(/doubles the SSH commands/);
  });

  it('requires admin for both methods', async () => {
    state.role = 'viewer';
    expect((await GET(request())).status).toBe(403);
    expect((await PUT(request('PUT', { mode: 'package' }))).status).toBe(403);
    expect(state.writes).toEqual([]);
  });

  it('writes and audits a valid mode', async () => {
    const res = await PUT(request('PUT', { mode: 'shadow' }));
    expect(res.status).toBe(200);
    expect(state.writes).toEqual([['os.collection_mode', 'shadow']]);
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0]).toMatchObject({ userId: 'u1', action: 'config.update', status: 'success' });
    expect(JSON.parse((state.audits[0] as { details: string }).details)).toEqual({ setting: 'os.collection_mode', value: 'shadow' });
    expect((await res.json()).data.mode).toBe('shadow');
  });

  it('rejects an unknown mode without writing', async () => {
    const res = await PUT(request('PUT', { mode: 'pkg' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('INVALID_MODE');
    expect(state.writes).toEqual([]);
  });

  it('rejects a missing body', async () => {
    const res = await PUT(request('PUT'));
    expect(res.status).toBe(400);
  });
});
