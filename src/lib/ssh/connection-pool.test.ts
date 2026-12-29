/**
 * The pool used to retry ANY exec failure on a fresh connection. Now that a connection lost
 * mid-command settles with `connectionLost` instead of rejecting, the retry must be limited to
 * "the channel never opened": otherwise a reboot, an OS update or a VM power action would run twice.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';

const h = vi.hoisted(() => ({
  connect: vi.fn(),
  exec: vi.fn(),
  execRetrying: vi.fn(),
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: async () => ({ values: [] }), execute: async () => ({}) },
  rowsToObjects: () => [],
}));
vi.mock('@/lib/crypto/keys', () => ({ decrypt: (v: string) => v }));
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'k'.repeat(32) }));
vi.mock('@/lib/collect/ssh', () => ({ connect: h.connect, exec: h.exec, execRetrying: h.execRetrying }));

import { SSHConnectionPool } from './connection-pool';

class FakeClient extends EventEmitter {
  ended = false;
  end() { this.ended = true; }
}

const cfg = { host: 'srv.test', port: 22, username: 'bosun-svc', privateKey: 'KEY' };
const result = (extra: Record<string, unknown> = {}) => ({ stdout: 'ok', stderr: '', exitCode: 0, durationMs: 1, ...extra });

beforeEach(() => {
  h.connect.mockReset();
  h.exec.mockReset();
  h.execRetrying.mockReset();
  h.connect.mockImplementation(async () => new FakeClient());
  h.execRetrying.mockImplementation((client: unknown, command: string, opts: unknown) => h.exec(client, command, opts));
});

describe('SSHConnectionPool.executeCommand retries', () => {
  it('does not run the command again when the connection is lost mid-command', async () => {
    const pool = new SSHConnectionPool();
    h.exec.mockResolvedValue(result({ exitCode: -1, connectionLost: true }));

    const r = await pool.executeCommand('srv1', cfg, 'reboot');

    expect(r).toMatchObject({ connectionLost: true, exitCode: -1 });
    expect(h.exec).toHaveBeenCalledTimes(1);
    expect(h.connect).toHaveBeenCalledTimes(1);
  });

  it('hands execRetrying a reconnect that drops the entry and opens a fresh connection', async () => {
    const pool = new SSHConnectionPool();
    h.execRetrying.mockImplementationOnce(async (_client: unknown, _command: string, _opts: unknown, reconnect: () => Promise<unknown>) => {
      expect(h.connect).toHaveBeenCalledTimes(1);
      await reconnect();
      expect(h.connect).toHaveBeenCalledTimes(2);
      return result({ stdout: 'second try' });
    });

    const r = await pool.executeCommand('srv1', cfg, 'uptime');

    expect(r.stdout).toBe('second try');
    expect(h.execRetrying).toHaveBeenCalledTimes(1);
    expect(h.connect).toHaveBeenCalledTimes(2);
  });

  it('passes stdin through, so a no-reply script can be retried on a new connection', async () => {
    const pool = new SSHConnectionPool();
    h.execRetrying.mockRejectedValueOnce(Object.assign(new Error('no reply'), { code: 'SSH_EXEC_NO_REPLY', stdinPending: true }));

    await expect(pool.executeCommand('srv1', cfg, 'launcher', { stdin: 'script' })).rejects.toMatchObject({ code: 'SSH_EXEC_NO_REPLY' });
    expect(h.execRetrying.mock.calls[0][2]).toMatchObject({ stdin: 'script' });
  });

  it('passes any other error straight through without retrying', async () => {
    const pool = new SSHConnectionPool();
    h.exec.mockRejectedValue(new Error('database is down'));

    await expect(pool.executeCommand('srv1', cfg, 'uptime')).rejects.toThrow('database is down');
    expect(h.exec).toHaveBeenCalledTimes(1);
  });

  it('uses a separate sign-in for a fresh command and leaves pooled connections alone', async () => {
    const pool = new SSHConnectionPool();
    await pool.executeCommand('srv1', cfg, 'terminal');
    const pooled = await h.connect.mock.results[0].value;
    expect(pool.getStats().connections).toBe(1);

    await pool.executeCommand('srv1', cfg, 'probe', { fresh: true });

    expect(h.connect).toHaveBeenCalledTimes(2);
    const fresh = await h.connect.mock.results[1].value;
    expect(pooled.ended).toBe(false);
    expect(fresh.ended).toBe(true);
    expect(pool.getStats().connections).toBe(1);
  });
});
