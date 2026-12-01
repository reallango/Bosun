import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'operator', authType: 'user' }),
}));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async () => ({ packageId: 'pkg', spec: { data: { permission: 'docker.view' } } }),
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async () => ({ values: [['login-1', 'Docker Hub']] }),
    execute: async () => ({}),
  },
}));
vi.mock('@/lib/collect/registry-budget', () => ({
  createRegistryBudget: () => ({ status: async () => h.rows }),
}));

import { GET } from './route';

describe('GET /api/widgets/[widgetId]/registry-budget', () => {
  it('hides rows whose login no longer exists and keeps anonymous and idle rows', async () => {
    h.rows = [
      { registry: 'docker.io', login: 'anonymous', used: 0, cap: 33, limit: 100, remaining: null, idle: true, noLimit: false, resetsAt: 1 },
      { registry: 'docker.io', login: 'login-1', used: 2, cap: 33, limit: 100, remaining: 90, idle: false, noLimit: false, resetsAt: 2 },
      { registry: 'docker.io', login: 'deleted-login', used: 9, cap: 33, limit: 100, remaining: 10, idle: false, noLimit: false, resetsAt: 3 },
    ];
    const res = await GET(
      new NextRequest('https://bosun.test/api/widgets/docker_containers/registry-budget?server_id=s1'),
      { params: Promise.resolve({ widgetId: 'docker_containers' }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { data: { registries: Array<Record<string, unknown>> } };
    expect(body.data.registries.map(r => [r.login, r.loginName, r.idle])).toEqual([
      ['anonymous', 'anonymous', true],
      ['login-1', 'Docker Hub', false],
    ]);
  });
});
