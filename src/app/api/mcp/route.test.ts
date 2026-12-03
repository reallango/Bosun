import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const requireAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/middleware', () => ({ requireAuth, clientIp: () => '127.0.0.1' }));

const db = vi.hoisted(() => ({
  packages: [{ id: 'docker', version: '1.0.0', content_hash: 'hash-a' }],
  widgets: [{ type: 'docker', display_name: 'Docker', enabled: 1 }],
}));
const query = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db/rqlite-client', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/db/rqlite-client')>();
  return { ...actual, rqlite: { ...actual.rqlite, query } };
});

import {
  catalogStreamStats,
  CATALOG_COALESCE_MS,
  markCatalogChanged,
  MAX_STREAMS_PER_PRINCIPAL,
  resetCatalogNotificationsForTests,
  STREAM_KEEP_ALIVE_MS,
} from '@/lib/mcp/list-changed';
import { DELETE, GET, POST } from './route';

const req = (path = '/api/mcp', init?: ConstructorParameters<typeof NextRequest>[1]) =>
  new NextRequest(`https://bosun.example.com${path}`, init);

const refusal = (status: number, message: string, code: string, headers?: HeadersInit) =>
  NextResponse.json({ data: null, error: { message, code } }, { status, headers });

const session = { userId: 'user-1', username: 'ana', role: 'admin', authType: 'session' as const };

const streamRequest = (signal?: AbortSignal) =>
  req('/api/mcp', { headers: { accept: 'text/event-stream', authorization: 'Bearer bosun_test' }, signal });

const decoder = new TextDecoder();
const firstText = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  const { value, done } = await reader.read();
  expect(done).toBe(false);
  return decoder.decode(value);
};

beforeEach(() => {
  vi.useFakeTimers();
  requireAuth.mockReset();
  db.packages = [{ id: 'docker', version: '1.0.0', content_hash: 'hash-a' }];
  db.widgets = [{ type: 'docker', display_name: 'Docker', enabled: 1 }];
  query.mockReset();
  query.mockImplementation(async (sql: string) => {
    if (String(sql).includes('FROM widget_packages')) {
      return { columns: ['id', 'version', 'content_hash'], types: [], values: db.packages.map(p => [p.id, p.version, p.content_hash]) };
    }
    return { columns: ['type', 'display_name', 'enabled'], types: [], values: db.widgets.map(w => [w.type, w.display_name, w.enabled]) };
  });
  resetCatalogNotificationsForTests();
});

afterEach(() => {
  resetCatalogNotificationsForTests();
  vi.useRealTimers();
});

describe('POST /api/mcp refusals', () => {
  it.each([
    [401, 'Invalid API key', 'INVALID_API_KEY'],
    [401, 'API key has expired', 'API_KEY_EXPIRED'],
    [401, 'API key has been revoked', 'API_KEY_REVOKED'],
    [401, 'Not authenticated', 'NOT_AUTHENTICATED'],
    [403, 'Insufficient permissions: requires "Admin" access', 'FORBIDDEN'],
  ])('answers %i %s as a JSON-RPC error', async (status, message, code) => {
    requireAuth.mockResolvedValue(refusal(status, message, code) as never);
    const response = await POST(req('/api/mcp', { method: 'POST' }));

    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message, data: { code } },
    });
  });

  it('never points at an OAuth resource-metadata document', async () => {
    requireAuth.mockResolvedValue(
      refusal(401, 'Not authenticated', 'NOT_AUTHENTICATED', {
        'WWW-Authenticate': 'Bearer resource_metadata="https://bosun.example.com/.well-known/oauth-protected-resource"',
      }) as never,
    );
    const challenge = (await POST(req('/api/mcp', { method: 'POST' }))).headers.get('www-authenticate');
    expect(challenge).toBe('Bearer realm="bosun"');
    expect(challenge).not.toContain('resource_metadata');
  });

  it('keeps a rate-limit Retry-After on the JSON refusal', async () => {
    requireAuth.mockResolvedValue(
      refusal(429, 'Too many requests for this API key', 'RATE_LIMITED', { 'Retry-After': '12' }) as never,
    );
    const response = await POST(req('/api/mcp', { method: 'POST' }));
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('12');
    expect((await response.json()).error.data.code).toBe('RATE_LIMITED');
  });
});

describe('GET and DELETE /api/mcp', () => {
  it('describes the endpoint for a plain GET', async () => {
    const response = await GET(req());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect((await response.json()).endpoint).toBe('https://bosun.example.com/api/mcp');
  });

  it('answers a streamable-HTTP GET without an event-stream Accept with a JSON 405', async () => {
    const response = await GET(req('/api/mcp', { headers: { accept: 'application/json', 'mcp-session-id': 'x' } }));
    expect(response.status).toBe(405);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect((await response.json()).error.message).toContain('POST JSON-RPC messages to /api/mcp');
  });

  it('answers DELETE with a JSON 405', async () => {
    const response = await DELETE();
    expect(response.status).toBe(405);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect((await response.json()).error.message).toContain('stateless');
  });
});

describe('GET /api/mcp event stream', () => {
  it('refuses an unauthenticated stream with the same JSON-RPC body as a POST', async () => {
    requireAuth.mockResolvedValue(refusal(401, 'Not authenticated', 'NOT_AUTHENTICATED') as never);
    const response = await GET(streamRequest());
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: 'Not authenticated', data: { code: 'NOT_AUTHENTICATED' } },
    });
    expect(catalogStreamStats().total).toBe(0);
  });

  it('opens an SSE stream and sends a keep-alive comment', async () => {
    requireAuth.mockResolvedValue(session as never);
    const response = await GET(streamRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.body).not.toBeNull();

    const reader = response.body!.getReader();
    expect(await firstText(reader)).toBe(': connected\n\n');

    const keepAlive = reader.read();
    await vi.advanceTimersByTimeAsync(STREAM_KEEP_ALIVE_MS);
    expect(decoder.decode((await keepAlive).value)).toBe(': keepalive\n\n');

    await reader.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(catalogStreamStats().total).toBe(0);
  });

  it('sends exactly one tools/list_changed notification for a catalog change', async () => {
    requireAuth.mockResolvedValue(session as never);
    const response = await GET(streamRequest());
    const reader = response.body!.getReader();
    expect(await firstText(reader)).toBe(': connected\n\n');
    await vi.advanceTimersByTimeAsync(0);

    db.packages = [{ id: 'docker', version: '1.1.0', content_hash: 'hash-b' }];
    const notification = reader.read();
    markCatalogChanged();
    markCatalogChanged();
    await vi.advanceTimersByTimeAsync(CATALOG_COALESCE_MS);

    const frame = decoder.decode((await notification).value);
    expect(frame).toContain('event: message');
    expect(frame).toContain('"method":"notifications/tools/list_changed"');
    expect(frame).not.toContain('params');

    await reader.cancel();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('releases the stream when the client aborts', async () => {
    requireAuth.mockResolvedValue(session as never);
    const controller = new AbortController();
    const response = await GET(streamRequest(controller.signal));
    const reader = response.body!.getReader();
    expect(await firstText(reader)).toBe(': connected\n\n');
    expect(catalogStreamStats().total).toBe(1);

    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(catalogStreamStats().total).toBe(0);
    expect((await reader.read()).done).toBe(true);
  });

  it('caps the open streams per principal', async () => {
    requireAuth.mockResolvedValue(session as never);
    const opened: Response[] = [];
    for (let i = 0; i < MAX_STREAMS_PER_PRINCIPAL; i++) {
      const response = await GET(streamRequest());
      expect(response.status).toBe(200);
      opened.push(response);
    }
    const refused = await GET(streamRequest());
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('30');
    const body = await refused.json();
    expect(body.error.data.code).toBe('TOO_MANY_STREAMS');
    expect(body.error.message).toContain('for this account');

    for (const response of opened) await response.body?.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(catalogStreamStats().total).toBe(0);
  });
});
