/**
 * Editing a credential entry: the permission a write needs must cover the servers the entry will apply to, not only
 * the ones it happened to be scoped to before. An empty `servers` list means "every server".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  manageCalls: [] as string[][],
  entry: { id: 'e1', name: 'Backup', fields: { registry: 'docker.io' }, servers: ['s1'] } as { id: string; name: string; fields: Record<string, string>; servers: string[] },
  updates: [] as Array<Record<string, unknown>>,
  created: [] as Array<Record<string, unknown>>,
  invalidations: [] as Array<[string, string[] | null]>,
  digestInvalidations: [] as string[][],
  budgetDeletes: [] as string[],
  kind: { id: 'backup', label: 'Backup', permission: 'docker.credentials' } as { id: string; label: string; permission: string },
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'operator', authType: 'user' }),
  clientIp: () => '10.0.0.1',
}));
vi.mock('@/lib/audit/logger', () => ({ logAudit: async () => {}, AuditActions: { WIDGET_CREDENTIAL: 'widget_credential.change' } }));
vi.mock('@/lib/db/rqlite-client', () => ({ rqlite: { query: async () => ({ columns: [], values: [] }), execute: async () => ({}) }, rowsToObjects: () => [] }));
vi.mock('@/lib/widgets/package-store', () => ({ getInstalledPackage: async () => null }));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  invalidateDatasets: async (type: string, servers: string[] | null) => { h.invalidations.push([type, servers]); },
  invalidateRegistryDigests: async (registries: string[]) => { h.digestInvalidations.push(registries); },
}));
vi.mock('@/lib/collect/registry-budget', () => ({
  createRegistryBudget: () => ({ deleteLogin: async (login: string) => { h.budgetDeletes.push(login); } }),
}));
vi.mock('@/lib/widgets/credentials', () => ({
  getCredentialEntry: async () => h.entry,
  updateCredential: async (_pkg: string, _kind: unknown, id: string, body: Record<string, unknown>) => {
    h.updates.push(body);
    return { id, name: String(body.name ?? 'Backup'), fields: { registry: 'docker.io' }, servers: body.servers ?? [] };
  },
  createCredential: async (_pkg: string, _kind: unknown, body: Record<string, unknown>) => {
    h.created.push(body);
    return { id: 'new', name: 'new', fields: { registry: 'ghcr.io' }, servers: body.servers ?? [] };
  },
  deleteCredential: async () => true,
  listCredentialEntries: async () => [],
}));
vi.mock('@/lib/widgets/credential-access', () => ({
  canViewKind: async () => true,
  canManageKind: async () => true,
  publicKind: (k: unknown) => k,
  kindForType: async () => ({ packageId: 'pkg', kind: h.kind, kinds: [h.kind] }),
  requireKindManage: async (_auth: unknown, _kind: unknown, servers: string[]) => { h.manageCalls.push(servers); return null; },
  manageTargets: (existing: string[], next: string[] | null) => {
    if (next === null) return existing;
    if (!next.length) return [];
    return Array.from(new Set([...existing, ...next]));
  },
}));

import { DELETE, POST, PUT } from './route';

function put(b: Record<string, unknown>): NextRequest {
  return new NextRequest('https://bosun.test/api/widgets/docker_containers/credentials', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'backup', id: 'e1', ...b }),
  });
}
const params = { params: Promise.resolve({ widgetId: 'docker_containers' }) };
const del = (query: string) => new NextRequest(`https://bosun.test/api/widgets/docker_containers/credentials${query}`, { method: 'DELETE' });
const post = (b: Record<string, unknown>) => new NextRequest('https://bosun.test/api/widgets/docker_containers/credentials', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b),
});

describe('PUT /api/widgets/[widgetId]/credentials', () => {
  beforeEach(() => {
    h.manageCalls = []; h.updates = []; h.created = []; h.invalidations = []; h.digestInvalidations = []; h.budgetDeletes = [];
    h.entry = { id: 'e1', name: 'Backup', fields: { registry: 'docker.io' }, servers: ['s1'] };
    h.kind = { id: 'backup', label: 'Backup', permission: 'docker.credentials' };
  });

  it('asks for the permission on every server when the entry is widened to all of them', async () => {
    const res = await PUT(put({ name: 'Backup', servers: [] }), params);
    expect(res.status).toBe(200);
    expect(h.manageCalls).toEqual([[]]);
    expect(h.updates[0].servers).toEqual([]);
  });

  it('asks for the old scope as well as the new one', async () => {
    await PUT(put({ name: 'Backup', servers: ['s2'] }), params);
    expect(h.manageCalls).toEqual([['s1', 's2']]);
  });

  it('keeps the scope and asks for it when the body leaves it out', async () => {
    await PUT(put({ name: 'Renamed' }), params);
    expect(h.manageCalls).toEqual([['s1']]);
  });

  it('drops registry datasets for the old and new server scope after an edit', async () => {
    h.kind = { id: 'registry', label: 'Registry login', permission: 'docker.credentials' };
    await PUT(put({ kind: 'registry', name: 'Docker Hub', servers: ['s2'] }), params);
    expect(h.invalidations).toEqual([['docker_containers', ['s1', 's2']]]);
    expect(h.digestInvalidations).toEqual([['docker.io', 'docker.io']]);
  });

  it('drops registry datasets for every server when a new login is unscoped', async () => {
    h.kind = { id: 'registry', label: 'Registry login', permission: 'docker.credentials' };
    await POST(post({ kind: 'registry', name: 'Docker Hub', fields: {}, secrets: {} }), params);
    expect(h.invalidations).toEqual([['docker_containers', null]]);
    expect(h.digestInvalidations).toEqual([['ghcr.io']]);
  });

  it('drops registry datasets after a delete', async () => {
    h.kind = { id: 'registry', label: 'Registry login', permission: 'docker.credentials' };
    const res = await DELETE(del('?kind=registry&id=e1'), params);
    expect(res.status).toBe(200);
    expect(h.invalidations).toEqual([['docker_containers', ['s1']]]);
    expect(h.digestInvalidations).toEqual([['docker.io']]);
    expect(h.budgetDeletes).toEqual(['e1']);
  });
});
