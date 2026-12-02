import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
type HandleDisplay = (ws: unknown, parsedUrl: unknown, deps: unknown) => Promise<void>;
const { handleDisplay } = require('./ws-bridge.js') as { handleDisplay: HandleDisplay };

const sessionId = 'sess-12345678';
const future = new Date(Date.now() + 60_000).toISOString();

function fakeWs() {
  const closes: { code?: number; reason?: string }[] = [];
  return {
    ws: {
      readyState: 1,
      close: (code?: number, reason?: string) => { closes.push({ code, reason }); },
      on: () => undefined,
      send: () => undefined,
    } as never,
    closes,
  };
}

function row(usedAt: string | null) {
  return [[sessionId, 'user-1', 'srv-1', 'vnc', '127.0.0.1', 5900, future, null, usedAt]];
}

function deps(overrides: Record<string, unknown> = {}) {
  return {
    verifyToken: () => ({ userId: 'user-1' }),
    cookieHeader: 'access_token=test',
    clientIP: '127.0.0.1',
    audit: () => undefined,
    execute: vi.fn(async (_sql: string, _params?: unknown[]) => 1),
    queryRqlite: vi.fn(async () => row(null)),
    ...overrides,
  } as never;
}

const parsedUrl = { query: { sessionId }, pathname: '/ws/display' } as never;

describe('display WebSocket single-use claim', () => {
  it('refuses a session that was already used without writing to the database', async () => {
    const { ws, closes } = fakeWs();
    const execute = vi.fn(async (_sql: string, _params?: unknown[]) => 1);
    await handleDisplay(ws, parsedUrl, deps({ queryRqlite: async () => row(future), execute }));
    expect(closes[0]).toMatchObject({ code: 4003 });
    expect(closes[0].reason).toMatch(/already used/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses when another connection wins the atomic claim', async () => {
    const { ws, closes } = fakeWs();
    const execute = vi.fn(async (_sql: string, _params?: unknown[]) => 0);
    await handleDisplay(ws, parsedUrl, deps({ execute }));
    expect(closes[0]).toMatchObject({ code: 4003 });
    expect(closes[0].reason).toMatch(/already used/);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(String(execute.mock.calls[0][0])).toContain('SET used_at');
  });

  it('claims an unused session before opening the display', async () => {
    const { ws, closes } = fakeWs();
    const execute = vi.fn(async (_sql: string, _params?: unknown[]) => 1);
    const queryRqlite = vi.fn(async (sql: string) => (String(sql).includes('FROM display_sessions') ? row(null) : []));
    await handleDisplay(ws, parsedUrl, deps({ execute, queryRqlite }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(String(execute.mock.calls[0][0])).toContain('SET used_at');
    expect(closes.some(c => /already used/.test(c.reason || ''))).toBe(false);
  });
});
