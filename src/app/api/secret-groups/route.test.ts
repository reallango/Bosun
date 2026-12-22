import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  list: vi.fn(),
}));

vi.mock('@/lib/auth/middleware', () => ({ requireAuth: m.auth }));
vi.mock('@/lib/secrets/store', () => ({ listMyGroupSharing: m.list }));

import { GET } from './route';

const user = { userId: 'user-1', username: 'alice', role: 'operator', authType: 'session' };
const apiKey = { userId: 'apikey:key-1', username: 'key', role: 'viewer', authType: 'api_key' };
const data = {
  groups: [{ id: 'g-lab', name: 'test-lab', description: 'Shared test lab' }],
  secrets: [{
    name: 'lab/one', use_by: 'group', use_group: { id: 'g-lab', name: 'test-lab' },
    available_via: { id: 'g-lab', name: 'test-lab' }, usable: true, length: 18,
  }],
};
const request = () => new NextRequest('http://localhost/api/secret-groups');

beforeEach(() => {
  m.auth.mockReset().mockResolvedValue(user);
  m.list.mockReset().mockResolvedValue(data);
});

describe('GET /api/secret-groups', () => {
  it('refuses an unauthenticated request', async () => {
    m.auth.mockResolvedValue(new NextResponse('{}', { status: 401 }) as never);
    expect((await GET(request())).status).toBe(401);
    expect(m.list).not.toHaveBeenCalled();
  });

  it('returns the caller\'s own groups and shared secrets, with no value', async () => {
    const res = await GET(request());
    expect(res.status).toBe(200);
    expect(m.list).toHaveBeenCalledWith(user);
    const body = await res.json();
    expect(body).toEqual({ data });
    expect(JSON.stringify(body)).not.toContain('Zq7');
  });

  it('lets an API key call it and passes that key to the store', async () => {
    m.auth.mockResolvedValue(apiKey);
    const res = await GET(request());
    expect(res.status).toBe(200);
    expect(m.list).toHaveBeenCalledWith(apiKey);
  });

  it('reads as empty lists when the store errors', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    m.list.mockRejectedValueOnce(new Error('db down'));
    const res = await GET(request());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ data: { groups: [], secrets: [] } });
    expect(JSON.stringify(body)).not.toContain('db down');
    error.mockRestore();
  });
});
