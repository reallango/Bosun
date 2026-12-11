import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'user', role: 'viewer' }),
}));

import { GET } from './route';

describe('GET /api/os-packages', () => {
  it('lists the installed packages with their labels and manifest hints', async () => {
    const res = await GET(new NextRequest('https://bosun.test/api/os-packages'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((p: { id: string }) => p.id)).toEqual(['freebsd', 'linux', 'unraid', 'windows']);
    expect(body.data.find((p: { id: string }) => p.id === 'linux')).toMatchObject({
      name: 'Linux', label: 'Linux', family: 'posix', adminUser: 'root', adminHint: 'root, or a user with sudo',
    });
    expect(body.data.find((p: { id: string }) => p.id === 'windows')).toMatchObject({
      name: 'Windows', label: 'Windows', family: 'powershell', adminUser: 'Administrator', adminHint: 'A Windows administrator',
    });
    for (const pkg of body.data) {
      expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(pkg.icon).toBeTruthy();
    }
  });

  it('does not expose any secret material', async () => {
    const res = await GET(new NextRequest('https://bosun.test/api/os-packages'));
    const text = JSON.stringify(await res.json());
    expect(text).not.toMatch(/private|secret|password|token/i);
  });
});
