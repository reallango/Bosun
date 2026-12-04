import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: vi.fn() }));
const { query } = h;
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: h.query },
  rowsToObjects: (r: { columns?: string[]; values?: unknown[][] }) =>
    (r.values ?? []).map(v => Object.fromEntries((r.columns ?? []).map((c, i) => [c, v[i]]))),
}));

import { ntfySnapshot } from './settings';

function values(over: Record<string, string> = {}): Record<string, string> {
  return {
    'notifications.ntfy.enabled': 'true',
    'notifications.ntfy.server_url': 'https://ntfy.example.com',
    'notifications.ntfy.topic': 'Bosun',
    'notifications.ntfy.auth_type': 'token',
    'notifications.ntfy.token_enc': 'enc-token-value',
    'notifications.ntfy.password_enc': 'enc-password-value',
    'notifications.ntfy.public_url': 'https://bosun.example.com',
    'notifications.ntfy.decide_as_user_id': 'u-admin',
    'notifications.ntfy.require_totp': 'true',
    ...over,
  };
}

function install(v: Record<string, string>, admins: unknown[][] = [['u-admin', 'owner', 0]]) {
  query.mockImplementation(async (sql: string) => {
    if (sql.includes("LIKE 'notifications.ntfy.%'")) return { columns: ['key', 'value'], values: Object.entries(v) };
    if (sql.includes('FROM users')) return { columns: ['id', 'username', 'totp_enabled'], values: admins };
    return { columns: [], values: [] };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  install(values());
});

describe('the notifications settings API', () => {
  it('never returns the saved token or password', async () => {
    const s = await ntfySnapshot();
    expect(s.has_token).toBe(true);
    expect(s.has_password).toBe(true);
    expect(s.auth_type).toBe('token');
    const json = JSON.stringify(s);
    expect(json).not.toContain('enc-token-value');
    expect(json).not.toContain('enc-password-value');
    expect(json).not.toContain('token_enc');
    expect(json).not.toContain('password_enc');
  });

  it('warns when the two-factor setting is on but the deciding admin has no TOTP', async () => {
    const s = await ntfySnapshot();
    expect(s.require_totp).toBe(true);
    expect(s.decide_as_totp_missing).toBe(true);
    install(values(), [['u-admin', 'owner', 1]]);
    expect((await ntfySnapshot()).decide_as_totp_missing).toBe(false);
  });

  it('defaults every event off except access requests', async () => {
    install(values({ 'notifications.ntfy.events': '{}' }));
    const s = await ntfySnapshot();
    expect(s.events.access_requests).toBe(true);
    for (const key of ['access_decisions', 'alerts', 'server_status', 'bosun_updates', 'widget_updates', 'task_failures']) {
      expect(s.events[key]).toBe(false);
    }
    expect(s.events.min_severity).toBe('warning');
  });
});
