import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  role: 'admin' as 'admin' | 'viewer',
  rateAllowed: true,
  rollout: null as null | { status: 'running' | 'done'; id: string; started_at: string; updated_at: string; steps: { node: string; status: string }[] },
  write: vi.fn(),
  local: vi.fn(),
}));

vi.mock('@/lib/auth/middleware', async () => {
  const { NextResponse } = await import('next/server');
  return {
    requireUserOrFullKey: async () => (h.role === 'admin'
      ? { userId: 'u1', username: 'alice', role: 'admin' }
      : NextResponse.json({ error: { message: 'Forbidden' } }, { status: 403 })),
    clientIp: () => '127.0.0.1',
  };
});
vi.mock('@/lib/utils/rate-limiter', () => ({ consumeActionRateLimit: () => ({ allowed: h.rateAllowed }) }));
vi.mock('@/lib/update/rollout', () => ({
  getRollout: async () => h.rollout,
  checkForUpdate: vi.fn(), setUpdateConfig: vi.fn(), startRollback: vi.fn(), startRollout: vi.fn(), updateStatus: vi.fn(),
  UpdateError: class UpdateError extends Error {
    status: number; code: string;
    constructor(message: string, status: number, code: string) { super(message); this.status = status; this.code = code; }
  },
}));
vi.mock('@/lib/update/recheck', () => ({
  writeRecheckRequest: h.write,
  runLocalRecheck: h.local,
}));
vi.mock('@/lib/widgets/package-rollback', () => ({ parsePackageChoice: () => 'none' }));

import { POST } from './route';

const recheck = () => POST(new NextRequest('https://bosun.test/api/system/update', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'recheck' }),
}));

beforeEach(() => {
  h.role = 'admin';
  h.rateAllowed = true;
  h.rollout = null;
  h.write.mockReset().mockResolvedValue({ id: 'r1', at: '2026-12-28T10:00:00.000Z', by: 'alice' });
  h.local.mockReset().mockResolvedValue({ server_id: 's1' });
});

describe('POST /api/system/update { action: "recheck" }', () => {
  it('is admin only, like the rest of the route', async () => {
    h.role = 'viewer';
    const res = await recheck();
    expect(res.status).toBe(403);
    expect(h.write).not.toHaveBeenCalled();
    expect(h.local).not.toHaveBeenCalled();
  });

  it('uses the action rate limit', async () => {
    h.rateAllowed = false;
    const res = await recheck();
    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe('RATE_LIMITED');
    expect(h.write).not.toHaveBeenCalled();
  });

  it('does nothing harmful while an update runs', async () => {
    h.rollout = { id: '1', status: 'running', started_at: new Date().toISOString(), updated_at: new Date().toISOString(), steps: [{ node: 'node0', status: 'running' }] };
    const res = await recheck();
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('UPDATE_RUNNING');
    expect(h.write).not.toHaveBeenCalled();
    expect(h.local).not.toHaveBeenCalled();
  });

  it('writes the marker for the other nodes and looks again on this one', async () => {
    const res = await recheck();
    expect(res.status).toBe(200);
    expect(h.write).toHaveBeenCalledWith('alice');
    expect(h.local).toHaveBeenCalledTimes(1);
    expect((await res.json()).data.recheck).toMatchObject({ id: 'r1' });
  });

  it('names recheck when the action is unknown', async () => {
    const res = await POST(new NextRequest('https://bosun.test/api/system/update', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'nope' }),
    }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain('recheck');
  });
});
