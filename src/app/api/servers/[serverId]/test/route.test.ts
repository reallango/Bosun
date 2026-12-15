import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => {
  const state = {
    server: { id: 's1', name: 'host', hostname: '10.0.0.5', ssh_port: 2222, ssh_user: 'root', ssh_key_id: 'k1', platform: 'linux' } as Record<string, unknown>,
    queryError: null as Error | null,
    query: vi.fn(async (sql: string) => {
      if (state.queryError) throw state.queryError;
      if (/FROM servers WHERE id=\?/.test(sql)) {
        const columns = Object.keys(state.server);
        return { columns, types: columns.map(() => 'text'), values: [columns.map(c => state.server[c])] };
      }
      if (/FROM ssh_keys/.test(sql)) return { columns: ['private_key_enc'], types: ['text'], values: [['enc-key']] };
      return { columns: [], types: [], values: [] };
    }),
    execute: vi.fn(async (_sql: string, _params?: unknown[]) => ({ last_insert_id: '0', rows_affected: 1 })),
    executeCommand: vi.fn(async (_id: string, _cfg: unknown, _cmd: string) => ({ stdout: 'ok\n', stderr: '', exitCode: 0, durationMs: 1 })),
    logAudit: vi.fn(async (_entry: unknown) => undefined),
  };
  return state;
});

vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'test-master-key' }));
vi.mock('@/lib/crypto/keys', () => ({ decrypt: () => 'SUPER-SECRET-PRIVATE-KEY' }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: h.query, execute: h.execute },
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) =>
    r.values.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
}));
vi.mock('@/lib/auth/middleware', () => ({ requireLevel: async () => ({ userId: 'u1', username: 'u', role: 'admin' }) }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: h.logAudit, AuditActions: { SERVER_TEST: 'server.test' } }));
vi.mock('@/lib/ssh/connection-pool', () => ({ sshPool: { executeCommand: h.executeCommand } }));

import { POST } from './route';

const params = { params: Promise.resolve({ serverId: 's1' }) } as unknown as { params: { serverId: string } };
const post = () => POST(new NextRequest('https://bosun.test/api/servers/s1/test', { method: 'POST' }), params);

const sshError = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);

beforeEach(() => {
  h.queryError = null;
  h.query.mockClear();
  h.execute.mockClear();
  h.logAudit.mockClear();
  h.executeCommand.mockReset();
  h.executeCommand.mockResolvedValue({ stdout: 'ok\n', stderr: '', exitCode: 0, durationMs: 1 });
});

describe('POST /api/servers/[serverId]/test', () => {
  it.each([
    ['handshake timeout', sshError('Timed out while waiting for handshake', { level: 'client-timeout' }),
      'Timed out waiting for 10.0.0.5:2222 to answer SSH (is the host up and reachable on that port?)'],
    ['host unreachable', sshError('connect EHOSTUNREACH 10.0.0.5:2222', { code: 'EHOSTUNREACH' }),
      'Host unreachable (10.0.0.5:2222)'],
    ['connection refused', sshError('connect ECONNREFUSED 10.0.0.5:2222', { code: 'ECONNREFUSED' }),
      'Connection refused by 10.0.0.5:2222'],
    ['rejected login', sshError('All configured authentication methods failed', { level: 'client-authentication' }),
      'SSH login was rejected (key not accepted)'],
  ])('answers 502 SSH_FAILED for a %s and records it', async (_name, error, message) => {
    h.executeCommand.mockRejectedValue(error);
    const res = await post();

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ error: { message, code: 'SSH_FAILED' } });
    expect(JSON.stringify(body)).not.toContain('SUPER-SECRET-PRIVATE-KEY');

    expect(h.logAudit).toHaveBeenCalledTimes(1);
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1', serverId: 's1', action: 'server.test', status: 'failure', details: message, durationMs: expect.any(Number),
    }));

    // The host is marked offline with the reason, and last_seen is left alone.
    const offline = h.execute.mock.calls.find(([sql]) => /is_online = 0/.test(sql));
    expect(offline?.[0]).toBe('UPDATE servers SET is_online = 0, last_error = ? WHERE id = ?');
    expect(offline?.[1]).toEqual([message, 's1']);
    expect(h.execute.mock.calls.some(([sql]) => /last_seen/.test(sql))).toBe(false);
  });

  it('still answers 500 INTERNAL_ERROR for an error that did not come from SSH', async () => {
    h.executeCommand.mockRejectedValue(new Error('a bug in Bosun'));
    const res = await post();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { message: 'Internal server error', code: 'INTERNAL_ERROR' } });
    expect(h.logAudit).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('still answers 503 NO_QUORUM when the database has no leader', async () => {
    h.queryError = Object.assign(new Error('The database cluster has no leader'), { code: 'NO_QUORUM' });
    const res = await post();

    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('NO_QUORUM');
  });

  it('keeps the success response unchanged', async () => {
    const res = await post();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.success).toBe(true);
    expect(typeof body.data.latencyMs).toBe('number');
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'server.test', status: 'success', durationMs: expect.any(Number) }));
    expect(h.execute).toHaveBeenCalledWith('UPDATE servers SET is_online=1, last_seen=CURRENT_TIMESTAMP WHERE id=?', ['s1']);
  });
});
