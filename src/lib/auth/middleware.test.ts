import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const keyRole = vi.hoisted(() => ({ value: 'admin' as string }));
vi.mock('./api-key-auth', () => ({
  authenticateApiKey: async () => ({ ok: true, payload: { userId: 'apikey:k1', username: 'k1', role: keyRole.value, authType: 'api_key', apiKeyId: 'k1' } }),
}));
vi.mock('./jwt', () => ({ verifyAccessToken: () => null }));
vi.mock('./user-status', () => ({ getUserStatus: async () => null }));
vi.mock('@/lib/permissions/effective', () => ({ serverVisible: async () => true }));

import { requireUserOrFullKey, requireUserSession } from './middleware';

const withKey = () => new NextRequest('http://x/api/users', { headers: { authorization: 'Bearer bsn_' + 'a'.repeat(40) } });

describe('API keys on admin routes (#73)', () => {
  beforeEach(() => { keyRole.value = 'admin'; });

  it('lets a Full access API key through', async () => {
    const r = await requireUserOrFullKey(withKey(), 'admin');
    expect(r).not.toBeInstanceOf(NextResponse);
    expect((r as { apiKeyId?: string }).apiKeyId).toBe('k1');
  });

  it('refuses an API key below Full access', async () => {
    for (const role of ['viewer', 'operator']) {
      keyRole.value = role;
      const r = await requireUserOrFullKey(withKey(), 'admin');
      expect(r).toBeInstanceOf(NextResponse);
      expect((r as NextResponse).status).toBe(403);
    }
  });

  it('still refuses every API key where only a signed-in person may act', async () => {
    const r = await requireUserSession(withKey());
    expect(r).toBeInstanceOf(NextResponse);
    expect((r as NextResponse).status).toBe(403);
  });
});
