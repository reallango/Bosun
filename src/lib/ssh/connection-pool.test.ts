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
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: async () => ({ values: [] }), execute: async () => ({}) },
  rowsToObjects: () => [],
}));
vi.mock('@/lib/crypto/keys', () => ({ decrypt: (v: string) => v }));
vi.mock('@/lib/secrets', () => ({ getMasterKey: () => 'k'.repeat(32) }));
vi.mock('@/lib/collect/ssh', () => ({ connect: h.connect, exec: h.exec }));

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
  h.connect.mockImplementation(async () => new FakeClient());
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

  it('retries once, on a fresh connection, when the channel could not be opened', async () => {
    const pool = new SSHConnectionPool();
    h.exec
      .mockRejectedValueOnce(Object.assign(new Error('Channel open failure'), { code: 'SSH_CHANNEL_OPEN_FAILED' }))
      .mockResolvedValueOnce(result({ stdout: 'second try' }));

    const r = await pool.executeCommand('srv1', cfg, 'uptime');

    expect(r.stdout).toBe('second try');
    expect(h.exec).toHaveBeenCalledTimes(2);
    expect(h.connect).toHaveBeenCalledTimes(2);
  });

  it('passes any other error straight through without retrying', async () => {
    const pool = new SSHConnectionPool();
    h.exec.mockRejectedValue(new Error('database is down'));

    await expect(pool.executeCommand('srv1', cfg, 'uptime')).rejects.toThrow('database is down');
    expect(h.exec).toHaveBeenCalledTimes(1);
  });
});
