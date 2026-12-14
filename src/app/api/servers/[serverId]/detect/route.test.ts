import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => {
  const state = {
    server: { id: 's1', name: 'host', hostname: 'nas.lan', ssh_port: 22, ssh_user: 'root', ssh_key_id: 'k1', platform: 'linux' } as Record<string, unknown>,
    query: vi.fn(async (sql: string) => {
      if (/FROM servers WHERE id=\?/.test(sql)) {
        const columns = Object.keys(state.server);
        return { columns, types: columns.map(() => 'text'), values: [columns.map(c => state.server[c])] };
      }
      if (/FROM ssh_keys/.test(sql)) return { columns: ['private_key_enc'], types: ['text'], values: [['enc-key']] };
      return { columns: [], types: [], values: [] };
    }),
    execute: vi.fn(async (_sql: string, _params?: unknown[]) => ({ last_insert_id: '0', rows_affected: 1 })),
    detect: vi.fn(async () => ({ os_type: 'ubuntu', os_version: '24.04', os_codename: 'noble', kernel_version: '6.8', cpu_model: 'Xeon', cpu_cores: 4, total_ram_mb: 8192 })),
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
vi.mock('@/lib/audit/logger', () => ({ logAudit: h.logAudit, AuditActions: { SERVER_DETECT: 'server.detect' } }));
vi.mock('@/lib/ssh/detect', () => ({ detectServerOs: h.detect }));

import { POST } from './route';

const params = { params: Promise.resolve({ serverId: 's1' }) } as unknown as { params: { serverId: string } };
const post = () => POST(new NextRequest('https://bosun.test/api/servers/s1/detect', { method: 'POST' }), params);

beforeEach(() => {
  h.query.mockClear();
  h.execute.mockClear();
  h.logAudit.mockClear();
  h.detect.mockReset();
  h.detect.mockResolvedValue({ os_type: 'ubuntu', os_version: '24.04', os_codename: 'noble', kernel_version: '6.8', cpu_model: 'Xeon', cpu_cores: 4, total_ram_mb: 8192 });
});

describe('POST /api/servers/[serverId]/detect', () => {
  it.each([
    ['handshake timeout', Object.assign(new Error('Timed out while waiting for handshake'), { level: 'client-timeout' }),
      'Timed out waiting for nas.lan:22 to answer SSH (is the host up and reachable on that port?)'],
    ['host unreachable', Object.assign(new Error('connect EHOSTUNREACH nas.lan:22'), { code: 'EHOSTUNREACH' }),
      'Host unreachable (nas.lan:22)'],
    ['connection refused', Object.assign(new Error('connect ECONNREFUSED nas.lan:22'), { code: 'ECONNREFUSED' }),
      'Connection refused by nas.lan:22'],
    ['rejected login', Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' }),
      'SSH login was rejected (key not accepted)'],
  ])('answers 502 SSH_FAILED for a %s and records it', async (_name, error, message) => {
    h.detect.mockRejectedValue(error);
    const res = await post();

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ error: { message, code: 'SSH_FAILED' } });
    expect(JSON.stringify(body)).not.toContain('SUPER-SECRET-PRIVATE-KEY');
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1', serverId: 's1', action: 'server.detect', status: 'failure', details: message,
    }));
  });

  it('still answers 500 INTERNAL_ERROR for an error that did not come from SSH', async () => {
    h.detect.mockRejectedValue(new Error('a bug in Bosun'));
    const res = await post();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: { message: 'Internal server error', code: 'INTERNAL_ERROR' } });
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it('keeps the UNKNOWN_PLATFORM answer as it was', async () => {
    h.detect.mockRejectedValue(Object.assign(new Error('Unknown platform "plan9"'), { status: 422, code: 'UNKNOWN_PLATFORM' }));
    const res = await post();

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: { message: 'Unknown platform "plan9"', code: 'UNKNOWN_PLATFORM' } });
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it('keeps the success response unchanged', async () => {
    const res = await post();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ os_type: 'ubuntu', os_version: '24.04' });
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'server.detect', status: 'success', details: 'ubuntu 24.04' }));
  });
});
