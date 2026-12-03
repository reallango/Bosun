import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ntfy = require('./ntfy.js') as {
  DEFAULT_EVENTS: Record<string, boolean | string>;
  FRESH_WINDOW_MS: number;
  LINK_TTL_MS: number;
  TITLE_MAX: number;
  MESSAGE_MAX: number;
  parseNtfySettings: (values: Record<string, string>) => any;
  dispatchOnce: (deps: any) => Promise<any>;
  sendNtfy: (settings: any, payload: any, opts?: any) => Promise<any>;
  buildPayload: (n: any, s: any, links?: any) => any;
  generateToken: () => string;
  hashToken: (raw: string) => string;
};

const NOW = Date.parse('2026-12-03T12:00:00.000Z');

function values(over: Record<string, string> = {}): Record<string, string> {
  return {
    'notifications.ntfy.enabled': 'true',
    'notifications.ntfy.server_url': 'https://ntfy.example.com',
    'notifications.ntfy.topic': 'Bosun',
    'notifications.ntfy.auth_type': 'token',
    'notifications.ntfy.token_enc': 'enc-token',
    'notifications.ntfy.public_url': 'https://bosun.example.com',
    'notifications.ntfy.decide_as_user_id': 'u-admin',
    'notifications.ntfy.events': JSON.stringify({ access_requests: true }),
    ...over,
  };
}

function makeDb(rows: any[], statuses: Record<string, string> = { 'req-1': 'pending' }) {
  const state = {
    rows: rows.map((r, i) => ({ ...r, seq: i + 1 })),
    cursor: null as string | null,
    deliveries: new Map<string, { status: string; attempts: number; error: string | null }>(),
    links: [] as any[],
  };
  const query = vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes('FROM app_config WHERE key = ?')) {
      return state.cursor ? [{ value: state.cursor }] : [];
    }
    if (sql.includes('FROM notifications')) {
      const at = Date.parse(String(params[0]));
      const afterSeq = Number(params[2] ?? 0);
      return state.rows
        .filter(r => Date.parse(r.created_at) > at || (Date.parse(r.created_at) === at && Number(r.seq) > afterSeq))
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || Number(a.seq) - Number(b.seq));
    }
    if (sql.includes('FROM notification_deliveries WHERE notification_id IN')) {
      return params.filter(id => state.deliveries.has(String(id))).map(id => ({ notification_id: id }));
    }
    if (sql.includes('SELECT status FROM access_requests')) {
      const status = statuses[String(params[0])];
      return status ? [{ status }] : [];
    }
    return [];
  });
  const execute = vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes('INSERT OR IGNORE INTO notification_deliveries')) {
      const id = String(params[0]);
      if (state.deliveries.has(id)) return { rows_affected: 0 };
      state.deliveries.set(id, { status: 'sending', attempts: 0, error: null });
      return { rows_affected: 1 };
    }
    if (sql.includes('UPDATE notification_deliveries')) {
      const [status, attempts, error, id] = params;
      state.deliveries.set(String(id), { status: String(status), attempts: Number(attempts), error: error ? String(error) : null });
      return { rows_affected: 1 };
    }
    if (sql.includes('INSERT INTO phone_links')) {
      state.links.push({ hash: params[0], requestId: params[1], action: params[2], decideAs: params[3], createdAt: params[4], expiresAt: params[5] });
      return { rows_affected: 1 };
    }
    if (sql.includes('INSERT INTO app_config')) {
      state.cursor = String(params[1]);
      return { rows_affected: 1 };
    }
    return { rows_affected: 1 };
  });
  return { state, query, execute };
}

function notification(over: Record<string, unknown> = {}) {
  return {
    id: 'n1',
    kind: 'access_request',
    severity: 'warning',
    title: 'alice asks for access',
    message: 'alice asks to run a command.',
    link: '/settings/access-requests?id=req-1',
    data: JSON.stringify({ requestId: 'req-1', risk: 'high' }),
    created_at: new Date(NOW - 1000).toISOString(),
    ...over,
  };
}

describe('ntfy settings and payloads', () => {
  it('defaults to only Access requests being pushed', () => {
    const s = ntfy.parseNtfySettings({});
    expect(s.enabled).toBe(false);
    expect(s.topic).toBe('Bosun');
    expect(s.events.access_requests).toBe(true);
    for (const key of ['access_decisions', 'alerts', 'server_status', 'bosun_updates', 'widget_updates', 'task_failures']) {
      expect(s.events[key]).toBe(false);
    }
  });

  it('truncates title and message and uses view actions for access requests', () => {
    const s = ntfy.parseNtfySettings(values());
    const payload = ntfy.buildPayload(
      notification({ title: 'x'.repeat(300), message: 'y'.repeat(1000) }),
      s,
      { approveUrl: 'https://bosun.example.com/decide/a', denyUrl: 'https://bosun.example.com/decide/d' },
    );
    expect(payload.title.length).toBe(ntfy.TITLE_MAX);
    expect(payload.message.length).toBe(600);
    expect(payload.actions).toEqual([
      { action: 'view', label: 'Approve', url: 'https://bosun.example.com/decide/a', clear: true },
      { action: 'view', label: 'Deny', url: 'https://bosun.example.com/decide/d', clear: true },
    ]);
    expect(payload.click).toBe('https://bosun.example.com/settings/access-requests?id=req-1');
  });

  it('maps priority by risk, severity and kind', () => {
    const s = ntfy.parseNtfySettings(values());
    expect(ntfy.buildPayload(notification({ data: JSON.stringify({ requestId: 'r', risk: 'high' }) }), s).priority).toBe(5);
    expect(ntfy.buildPayload(notification({ data: JSON.stringify({ requestId: 'r', risk: 'low' }) }), s).priority).toBe(4);
    expect(ntfy.buildPayload(notification({ kind: 'alert', severity: 'critical' }), s).priority).toBe(5);
    expect(ntfy.buildPayload(notification({ kind: 'alert', severity: 'warning' }), s).priority).toBe(4);
    expect(ntfy.buildPayload(notification({ kind: 'task_failed' }), s).priority).toBe(3);
    expect(ntfy.buildPayload(notification({ kind: 'server_offline' }), s).priority).toBe(4);
  });
});

describe('ntfy dispatcher', () => {
  it('does nothing when this node is not the leader', async () => {
    const { query, execute } = makeDb([notification()]);
    const fetchImpl = vi.fn();
    const out = await ntfy.dispatchOnce({ values: values(), nowMs: NOW, isLeader: false, query, execute, decrypt: () => 't', fetchImpl });
    expect(out.skipped).toBe('not-leader');
    expect(query).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does nothing while the channel is disabled', async () => {
    const { query, execute } = makeDb([notification()]);
    const fetchImpl = vi.fn();
    const out = await ntfy.dispatchOnce({ values: values({ 'notifications.ntfy.enabled': 'false' }), nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl });
    expect(out.skipped).toBe('disabled');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends only event kinds whose checkbox is on', async () => {
    const rows = [notification(), notification({ id: 'n2', kind: 'widget_update', data: '{}', created_at: new Date(NOW).toISOString() })];
    const { query, execute } = makeDb(rows);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    await ntfy.dispatchOnce({ values: values(), nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchImpl.mock.calls[0] as any)[1].body);
    expect(body.title).toContain('alice');
  });

  it('sends server status and failed tasks when those boxes are on', async () => {
    const rows = [
      notification({ id: 'o1', kind: 'server_offline', data: JSON.stringify({ serverId: 's1' }) }),
      notification({ id: 't1', kind: 'task_failed', data: JSON.stringify({ scheduleId: 'x' }), created_at: new Date(NOW).toISOString() }),
    ];
    const { query, execute } = makeDb(rows);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    await ntfy.dispatchOnce({
      values: values({ 'notifications.ntfy.events': JSON.stringify({ server_status: true, task_failures: true }) }),
      nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('respects the alert minimum severity', async () => {
    const rows = [notification({ id: 'a1', kind: 'alert', severity: 'warning', data: '{}', created_at: new Date(NOW).toISOString() })];
    const { query, execute } = makeDb(rows);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    await ntfy.dispatchOnce({
      values: values({ 'notifications.ntfy.events': JSON.stringify({ alerts: true, min_severity: 'critical' }) }),
      nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    await ntfy.dispatchOnce({
      values: values({ 'notifications.ntfy.events': JSON.stringify({ alerts: true, min_severity: 'warning' }) }),
      nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('stores a cursor and pushes each row at most once', async () => {
    const { state, query, execute } = makeDb([notification()]);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    await ntfy.dispatchOnce({ values: values(), nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(state.cursor as string)).toEqual({ at: notification().created_at, seq: 1 });
    expect(state.deliveries.get('n1')?.status).toBe('sent');

    await ntfy.dispatchOnce({
      values: values({ 'notifications.ntfy.cursor': state.cursor as string }),
      nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('uses the rowid tiebreaker so rows in the same second are not re-read forever', async () => {
    const at = new Date(NOW).toISOString();
    const rows = [
      notification({ id: 'n1', created_at: at }),
      notification({ id: 'n2', created_at: at }),
    ];
    const { query, execute } = makeDb(rows);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    await ntfy.dispatchOnce({
      values: values({ 'notifications.ntfy.cursor': JSON.stringify({ at, seq: 1 }) }),
      nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse((fetchImpl.mock.calls[0] as any)[1].body).title).toContain('alice');
  });

  it('does not flood the phone with rows older than ten minutes when starting', async () => {
    const old = notification({ created_at: new Date(NOW - 20 * 60 * 1000).toISOString() });
    const { query, execute } = makeDb([old]);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    await ntfy.dispatchOnce({ values: values(), nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('mints two one-hour links, stores only hashes, and never puts the raw token in the payload or logs', async () => {
    const { state, query, execute } = makeDb([notification()]);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    const warn = vi.fn();
    await ntfy.dispatchOnce({ values: values(), nowMs: NOW, query, execute, decrypt: () => 'SECRET-TOKEN', fetchImpl, warn });

    expect(state.links).toHaveLength(2);
    expect(state.links.map(l => l.action).sort()).toEqual(['approve', 'deny']);
    for (const link of state.links) {
      expect(link.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(Date.parse(link.expiresAt) - NOW).toBe(ntfy.LINK_TTL_MS);
      expect(link.decideAs).toBe('u-admin');
    }
    const body = (fetchImpl.mock.calls[0] as any)[1].body as string;
    const headers = (fetchImpl.mock.calls[0] as any)[1].headers;
    expect(headers.Authorization).toBe('Bearer SECRET-TOKEN');
    expect(body).not.toContain('SECRET-TOKEN');
    expect(body).toContain('/decide/');
    expect(warn).not.toHaveBeenCalled();
    for (const call of warn.mock.calls) expect(String(call[0])).not.toContain('SECRET-TOKEN');
  });

  it('uses Basic auth for username/password settings', async () => {
    const { query, execute } = makeDb([notification()]);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => '' }));
    await ntfy.dispatchOnce({
      values: values({ 'notifications.ntfy.auth_type': 'user', 'notifications.ntfy.username': 'bob', 'notifications.ntfy.password_enc': 'enc-pass' }),
      nowMs: NOW, query, execute, decrypt: () => 'pw', fetchImpl,
    });
    expect((fetchImpl.mock.calls[0] as any)[1].headers.Authorization).toBe(`Basic ${Buffer.from('bob:pw').toString('base64')}`);
  });

  it('retries a failing push, marks it failed, and logs without the credential', async () => {
    const { state, query, execute } = makeDb([notification()]);
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 503, text: async () => 'down' }));
    const warn = vi.fn();
    await ntfy.dispatchOnce({
      values: values(), nowMs: NOW, query, execute, decrypt: () => 'SECRET-TOKEN',
      fetchImpl, warn, retryDelaysMs: [0, 0, 0],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(state.deliveries.get('n1')).toMatchObject({ status: 'failed', attempts: 4 });
    expect(warn).toHaveBeenCalled();
    for (const call of warn.mock.calls) expect(String(call[0])).not.toContain('SECRET-TOKEN');
  });

  it('does not send an access request that is no longer pending', async () => {
    const { query, execute } = makeDb([notification()], { 'req-1': 'approved' });
    const fetchImpl = vi.fn();
    await ntfy.dispatchOnce({ values: values(), nowMs: NOW, query, execute, decrypt: () => 't', fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('ntfy tokens', () => {
  it('generates 32 random bytes as base64url and stores only a SHA-256 hash', () => {
    const token = ntfy.generateToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(ntfy.hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(ntfy.hashToken(token)).not.toContain(token);
    expect(ntfy.generateToken()).not.toBe(token);
  });
});
