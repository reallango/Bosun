/** The power route hands the busy-guard override of the body to performServerPower, and nothing else of the body. */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const state = vi.hoisted(() => ({
  auth: null as NextResponse | null,
  calls: [] as unknown[][],
  outcome: null as null | { ok: true; action: string } | { ok: false; response: NextResponse },
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => state.auth ?? { userId: 'u1', username: 'Ada', role: 'admin', authType: 'session' },
  clientIp: () => '10.0.0.1',
}));
vi.mock('@/lib/servers/power', () => ({
  performServerPower: async (...args: unknown[]) => { state.calls.push(args); return state.outcome; },
}));

import { POST } from './route';

const post = (body: unknown) => POST(
  new NextRequest('http://localhost/api/servers/s1/power', { method: 'POST', body: JSON.stringify(body) }),
  { params: Promise.resolve({ serverId: 's1' }) },
);

beforeEach(() => {
  state.auth = null;
  state.calls = [];
  state.outcome = { ok: true, action: 'restart' };
});

describe('POST /api/servers/[serverId]/power and the busy guard', () => {
  it('runs the power action and passes the override of the body to the one power path', async () => {
    const res = await post({ action: 'restart', confirm: true, override_busy: true, override_text: 'tower' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { success: true, action: 'restart' } });
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0].slice(2)).toEqual(['restart', true, '10.0.0.1', { allowOverride: true, overrideBusy: true, overrideText: 'tower' }]);
  });

  it('leaves both override fields undefined when the body has none', async () => {
    await post({ action: 'shutdown', confirm: true });
    expect(state.calls[0][5]).toEqual({ allowOverride: true, overrideBusy: undefined, overrideText: undefined });
  });

  it('returns the busy refusal of the power path unchanged', async () => {
    state.outcome = {
      ok: false,
      response: NextResponse.json({ error: { message: 'Parity check is busy: 62% done.', code: 'HOST_BUSY' } }, { status: 409 }),
    };
    const res = await post({ action: 'restart', confirm: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { message: 'Parity check is busy: 62% done.', code: 'HOST_BUSY' } });
  });

  it('rejects an unreadable body before anything else, and needs an authenticated caller', async () => {
    const bad = await POST(
      new NextRequest('http://localhost/api/servers/s1/power', { method: 'POST', body: 'not json' }),
      { params: Promise.resolve({ serverId: 's1' }) },
    );
    expect(bad.status).toBe(400);
    expect(state.calls).toEqual([]);
    state.auth = NextResponse.json({ error: { message: 'Unauthorized', code: 'UNAUTHORIZED' } }, { status: 401 });
    const denied = await post({ action: 'restart', confirm: true });
    expect(denied.status).toBe(401);
    expect(state.calls).toEqual([]);
  });
});
