import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  removeInstance: vi.fn(),
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: m.auth,
  clientIp: () => '127.0.0.1',
}));

vi.mock('@/lib/secrets/store', () => ({
  listSecrets: m.list,
  createSecret: m.create,
  deleteSecretsByInstance: m.removeInstance,
}));

import { DELETE, GET, POST } from './route';

const auth = { userId: 'user-1', username: 'alice', role: 'admin', authType: 'session' };
const meta = { name: 'vm/test', length: 20, instance: 'lab-a' };

const request = (method: string, url: string, body?: unknown) => new NextRequest(url, {
  method,
  ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
});

beforeEach(() => {
  m.auth.mockReset().mockResolvedValue(auth);
  m.list.mockReset().mockResolvedValue([meta]);
  m.create.mockReset().mockResolvedValue(meta);
  m.removeInstance.mockReset().mockResolvedValue({ instance: 'lab-a', deleted: 2, skipped: 1 });
});

describe('GET /api/secrets', () => {
  it('lists every secret the caller may see, and only one instance when asked', async () => {
    const all = await GET(request('GET', 'http://localhost/api/secrets'));
    expect(all.status).toBe(200);
    expect(m.list).toHaveBeenCalledWith(auth, { instance: null });

    const one = await GET(request('GET', 'http://localhost/api/secrets?instance=lab-a'));
    expect(one.status).toBe(200);
    expect(m.list).toHaveBeenLastCalledWith(auth, { instance: 'lab-a' });
  });

  it('passes a refused filter through with its status', async () => {
    m.list.mockRejectedValue(Object.assign(new Error('instance must be 1 to 64 characters'), { status: 400, code: 'VALIDATION' }));
    const res = await GET(request('GET', 'http://localhost/api/secrets?instance=Bad'));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ message: 'instance must be 1 to 64 characters', code: 'VALIDATION' });
  });
});

describe('POST /api/secrets', () => {
  it('passes the instance label through', async () => {
    const res = await POST(request('POST', 'http://localhost/api/secrets', { name: 'vm/test', instance: 'lab-a' }));
    expect(res.status).toBe(201);
    expect(m.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'vm/test', instance: 'lab-a' }));
    expect(await res.json()).toEqual({ data: { handle: 'secret:vm/test', name: 'vm/test', length: 20 } });
  });
});

describe('DELETE /api/secrets', () => {
  it('refuses to delete without an instance', async () => {
    const res = await DELETE(request('DELETE', 'http://localhost/api/secrets', { confirm: true }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'INVALID_PARAMS' });
    expect(m.removeInstance).not.toHaveBeenCalled();
  });

  it('requires confirm: true', async () => {
    const res = await DELETE(request('DELETE', 'http://localhost/api/secrets?instance=lab-a', {}));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'CONFIRM_REQUIRED' });
    expect(m.removeInstance).not.toHaveBeenCalled();
  });

  it('deletes one instance and returns the counts', async () => {
    const res = await DELETE(request('DELETE', 'http://localhost/api/secrets?instance=lab-a', { confirm: true }));
    expect(res.status).toBe(200);
    expect(m.removeInstance).toHaveBeenCalledWith('lab-a', auth, '127.0.0.1');
    expect(await res.json()).toEqual({ data: { instance: 'lab-a', deleted: 2, skipped: 1 } });
  });

  it('refuses an unauthenticated request', async () => {
    m.auth.mockResolvedValue(new NextResponse('{}', { status: 401 }) as never);
    expect((await DELETE(request('DELETE', 'http://localhost/api/secrets?instance=lab-a', { confirm: true }))).status).toBe(401);
    expect(m.removeInstance).not.toHaveBeenCalled();
  });
});
