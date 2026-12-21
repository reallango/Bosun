import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  update: vi.fn(),
  share: vi.fn(),
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: m.auth,
  requireUserSession: vi.fn(),
  clientIp: () => '127.0.0.1',
}));

vi.mock('@/lib/secrets/store', () => ({
  updateSecretExpiry: m.update,
  setSecretGroupShare: m.share,
  deleteSecret: vi.fn(),
  revealSecret: vi.fn(),
}));

import { PATCH } from './route';

const auth = { userId: 'user-1', username: 'alice', role: 'admin', authType: 'session' };
const meta = { name: 'vm/test', expires_at: null, expired: false, purge_at: null };
const params = (name: string[]) => ({ params: Promise.resolve({ name }) });
const request = (body: unknown) => new NextRequest('http://localhost/api/secrets/vm/test', {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

beforeEach(() => {
  m.auth.mockReset().mockResolvedValue(auth);
  m.update.mockReset().mockResolvedValue(meta);
  m.share.mockReset().mockResolvedValue({ ...meta, use_by: 'group', use_group: { id: 'g-lab', name: 'test-lab' } });
});

describe('PATCH /api/secrets/{name}', () => {
  it('refuses an unauthenticated request', async () => {
    m.auth.mockResolvedValue(new NextResponse('{}', { status: 401 }) as never);
    expect((await PATCH(request({ expires_in_hours: 24 }), params(['vm', 'test']))).status).toBe(401);
    expect(m.update).not.toHaveBeenCalled();
  });

  it('requires expires_in_hours and a JSON object', async () => {
    expect((await PATCH(request({}), params(['vm', 'test']))).status).toBe(400);
    expect((await PATCH(request('{nope'), params(['vm', 'test']))).status).toBe(400);
    expect(m.update).not.toHaveBeenCalled();
  });

  it('passes a slash-containing name and null through to the service', async () => {
    const res = await PATCH(request({ expires_in_hours: null }), params(['vm', 'test']));
    expect(res.status).toBe(200);
    expect(m.update).toHaveBeenCalledWith('vm/test', null, auth, '127.0.0.1');
    expect(await res.json()).toEqual({ data: meta });
  });

  it('passes a service refusal through with its status and code', async () => {
    m.update.mockRejectedValue(Object.assign(new Error('Not permitted'), { status: 403, code: 'FORBIDDEN' }));
    const res = await PATCH(request({ expires_in_hours: 24 }), params(['vm', 'test']));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatchObject({ message: 'Not permitted', code: 'FORBIDDEN' });
  });

  it('shares with a group and stops sharing through the same route', async () => {
    const shared = await PATCH(request({ use_group: 'test-lab' }), params(['vm', 'test']));
    expect(shared.status).toBe(200);
    expect(m.share).toHaveBeenCalledWith('vm/test', 'test-lab', auth, '127.0.0.1');
    expect(m.update).not.toHaveBeenCalled();

    const unshared = await PATCH(request({ use_group: null }), params(['vm', 'test']));
    expect(unshared.status).toBe(200);
    expect(m.share).toHaveBeenLastCalledWith('vm/test', null, auth, '127.0.0.1');
  });
});
