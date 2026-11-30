import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { GateError } from '@/lib/reachability/service';

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 7, username: 'ana', role: 'admin', authType: 'user' }),
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/reachability/service', async importActual => {
  const actual = await importActual<typeof import('@/lib/reachability/service')>();
  return {
    ...actual,
    listGates: vi.fn(),
    listServerGates: vi.fn(),
    getGate: vi.fn(),
    upsertGate: vi.fn(),
    deleteGate: vi.fn(),
    checkGateNow: vi.fn(),
  };
});

import { listGates } from '@/lib/reachability/service';
import { GET as listAll } from './route';
import { GET as listServer } from '../servers/[serverId]/gates/route';
import { DELETE, GET, PUT } from '../servers/[serverId]/gates/[kind]/[name]/route';
import { POST as checkNow } from '../servers/[serverId]/gates/[kind]/[name]/check/route';
import { GET as legacyList } from '@/app/api/container-gates/route';
import { GET as legacyServerList } from '@/app/api/servers/[serverId]/container-gates/route';
import { DELETE as legacyDelete, GET as legacyGet, PUT as legacyPut } from '@/app/api/servers/[serverId]/container-gates/[container]/route';
import { POST as legacyCheck } from '@/app/api/servers/[serverId]/container-gates/[container]/check/route';

const gate = { id: 'g1', resource: { kind: 'service', name: 'edge' } };
const ctx = (kind = 'service', name = 'edge') => ({ params: Promise.resolve({ serverId: 's1', kind, name }) });
const request = (method = 'GET', body?: string) => new NextRequest('http://localhost/api/test', {
  method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body }),
});

beforeEach(() => { vi.clearAllMocks(); });

describe('the reachability gate API', () => {
  it('lists every gate the caller may see', async () => {
    vi.mocked(listGates).mockResolvedValue([gate] as never);
    const res = await listAll(request());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { gates: [gate] } });
  });

  it('lists the gates of one server', async () => {
    const { listServerGates } = await import('@/lib/reachability/service');
    vi.mocked(listServerGates).mockResolvedValue([gate] as never);
    const res = await listServer(request(), { params: Promise.resolve({ serverId: 's1' }) });
    expect(res.status).toBe(200);
    expect(vi.mocked(listServerGates)).toHaveBeenCalledWith(expect.objectContaining({ userId: 7 }), 's1');
  });

  it('refuses a body that is not JSON and one that is not an object', async () => {
    expect((await PUT(request('PUT', '{'), ctx())).status).toBe(400);
    expect((await PUT(request('PUT', '[]'), ctx())).status).toBe(400);
  });

  it('passes the kind, the name, the body and the client IP to the service', async () => {
    const { upsertGate } = await import('@/lib/reachability/service');
    vi.mocked(upsertGate).mockResolvedValue(gate as never);
    const res = await PUT(request('PUT', JSON.stringify({ widget_type: 'edge_widget', urls: ['http://edge:3042/', 'http://edge:3042/b'], mode: 'any', options: { region: 'eu' } })), ctx());
    expect(res.status).toBe(200);
    expect(vi.mocked(upsertGate)).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 7 }), 's1', 'service', 'edge',
      { widget_type: 'edge_widget', urls: ['http://edge:3042/', 'http://edge:3042/b'], mode: 'any', options: { region: 'eu' } }, '127.0.0.1',
    );
  });

  it('turns a gate error into its status and code', async () => {
    const { upsertGate } = await import('@/lib/reachability/service');
    vi.mocked(upsertGate).mockRejectedValue(new GateError('url must start with http:// or https://', 400, 'VALIDATION'));
    const res = await PUT(request('PUT', JSON.stringify({ url: 'ftp://x/' })), ctx());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { message: 'url must start with http:// or https://', code: 'VALIDATION' } });
  });

  it('gets one gate, checks now, and deletes it', async () => {
    const service = await import('@/lib/reachability/service');
    vi.mocked(service.getGate).mockResolvedValue(gate as never);
    vi.mocked(service.checkGateNow).mockResolvedValue({ service_state: 'up', ok: true, status: 200, ms: 4 });
    vi.mocked(service.deleteGate).mockResolvedValue();

    const got = await GET(request(), ctx());
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({ data: { gate } });

    const checked = await checkNow(request('POST'), ctx());
    expect(checked.status).toBe(200);
    expect(await checked.json()).toMatchObject({ data: { result: { ok: true, status: 200 } } });

    const deleted = await DELETE(request('DELETE'), ctx());
    expect(deleted.status).toBe(200);
    expect(vi.mocked(service.deleteGate)).toHaveBeenCalledWith(expect.objectContaining({ userId: 7 }), 's1', 'service', 'edge', '127.0.0.1');
  });

  it('keeps the old container-gate paths working as aliases', async () => {
    const service = await import('@/lib/reachability/service');
    vi.mocked(service.listGates).mockResolvedValue([gate] as never);
    vi.mocked(service.listServerGates).mockResolvedValue([gate] as never);
    vi.mocked(service.getGate).mockResolvedValue(gate as never);
    vi.mocked(service.upsertGate).mockResolvedValue(gate as never);
    vi.mocked(service.checkGateNow).mockResolvedValue({ ok: true });
    vi.mocked(service.deleteGate).mockResolvedValue();

    expect((await legacyList(request())).status).toBe(200);
    expect((await legacyServerList(request(), { params: Promise.resolve({ serverId: 's1' }) })).status).toBe(200);
    const legacyCtx = { params: Promise.resolve({ serverId: 's1', container: 'edge' }) };
    expect((await legacyGet(request(), legacyCtx)).status).toBe(200);
    expect((await legacyPut(request('PUT', JSON.stringify({ url: 'http://edge/' })), legacyCtx)).status).toBe(200);
    expect(vi.mocked(service.upsertGate)).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: 7 }), 's1', 'container', 'edge', { url: 'http://edge/' }, '127.0.0.1',
    );
    expect((await legacyCheck(request('POST'), legacyCtx)).status).toBe(200);
    expect((await legacyDelete(request('DELETE'), legacyCtx)).status).toBe(200);
  });

  it('returns 404 when the service does not know the gate', async () => {
    const { getGate } = await import('@/lib/reachability/service');
    vi.mocked(getGate).mockRejectedValue(new GateError('Gate not found', 404, 'NOT_FOUND'));
    const res = await GET(request(), ctx('service', 'nope'));
    expect(res.status).toBe(404);
  });
});
