import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ provisioning: undefined as object | undefined }));

vi.mock('./registry', () => ({
  getAdapter: (platform: string) => ({
    id: platform, windows: false, family: 'posix',
    manifest: { name: 'FreeBSD', ...(h.provisioning ? { provisioning: h.provisioning } : {}) },
  }),
  findAdapter: (platform: string) => ({ id: platform || 'linux' }),
  listAdapters: () => [{ id: 'freebsd' }],
}));
vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'admin', role: 'admin' }),
  requireRole: () => null,
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/secrets/store', () => ({
  SecretError: class SecretError extends Error {},
  resolveSecretRef: async () => { throw new Error('resolveSecretRef must not be called for a plaintext password'); },
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: async () => ({ values: [] }), execute: async () => ({}) },
}));

import { getProvisioningSection, provisionFromPackages, ProvisioningUnsupportedError } from './provision-run';

describe('a package without provisioning', () => {
  it('reports PROVISIONING_UNSUPPORTED from the helper', () => {
    expect(() => getProvisioningSection('freebsd')).toThrow(ProvisioningUnsupportedError);
    try {
      getProvisioningSection('freebsd');
    } catch (error) {
      expect((error as ProvisioningUnsupportedError).code).toBe('PROVISIONING_UNSUPPORTED');
      expect((error as ProvisioningUnsupportedError).status).toBe(409);
      expect((error as Error).message).toMatch(/no provisioning section/);
    }
  });

  it('answers 409 PROVISIONING_UNSUPPORTED in package mode', async () => {
    const res = await provisionFromPackages(new NextRequest('https://bosun.test/api/servers/provision', {
      method: 'POST',
      body: JSON.stringify({ hostname: 'bsd.test', admin_username: 'root', admin_password: 'secret', platform: 'freebsd' }),
    }));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('PROVISIONING_UNSUPPORTED');
  });
});
