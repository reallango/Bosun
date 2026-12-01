import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

const h = vi.hoisted(() => ({ connect: vi.fn() }));

vi.mock('@/lib/db/rqlite-client', () => ({ rqlite: {}, rowsToObjects: () => [] }));
// Only the transport is faked: exec()/execRetrying() stay real, so the retry really runs.
vi.mock('@/lib/collect/ssh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/collect/ssh')>();
  return { ...actual, connect: h.connect };
});

import { asRootCommand, sshExec } from './admin-exec';

const decode = (cmd: string) => Buffer.from(/printf %s '([A-Za-z0-9+/=]+)'/.exec(cmd)![1], 'base64').toString();

describe('asRootCommand', () => {
  it('sends the sudo password on stdin, never on the command line, and closes the script\'s stdin', () => {
    const r = asRootCommand({ host: 'h', port: 22, username: 'admin', password: 'pw' }, "s3cr'et", 'id -u');
    expect(r.command).toMatch(/^sudo -S -p '' sh -c /);
    expect(r.command).not.toContain("s3cr'et");
    expect(r.stdin).toBe("s3cr'et\n");
    expect(decode(r.command)).toBe('exec </dev/null\nid -u');
  });

  it('runs directly for root', () => {
    const r = asRootCommand({ host: 'h', port: 22, username: 'root', password: 'pw' }, 'pw', 'true');
    expect(r.command.startsWith('sh -c ')).toBe(true);
    expect(r.stdin).toBe('');
  });
});

class FakeStream extends EventEmitter {
  stderr = new EventEmitter();
  closed = 0;
  close() { this.closed += 1; }
  destroy() { }
  signal() { }
  end() { }
}

class FakeClient extends EventEmitter {
  commands: string[] = [];
  ended = false;
  onExec?: (cb: (err: Error | null, stream?: FakeStream) => void, stream: FakeStream) => void;

  end() { this.ended = true; }
  exec(command: string, a: unknown, b?: unknown) {
    const cb = (typeof a === 'function' ? a : b) as (err: Error | null, stream?: FakeStream) => void;
    const stream = new FakeStream();
    this.commands.push(command);
    if (this.onExec) this.onExec(cb, stream); else cb(null, stream);
    return stream;
  }
}

const cfg = { host: 'h', port: 22, username: 'admin', password: 'pw' };

describe('sshExec retry (host-side stall)', () => {
  beforeEach(() => h.connect.mockReset());

  it('retries the script once on a fresh connection when the exec reply never came', async () => {
    const stuck = new FakeClient();               // the server never answers the exec request
    stuck.onExec = () => { };
    const working = new FakeClient();
    working.onExec = (cb, stream) => { cb(null, stream); stream.emit('close', 0); };
    h.connect.mockResolvedValueOnce(stuck).mockResolvedValueOnce(working);

    const r = await sshExec(cfg, { command: 'launcher', stdin: 'script' }, { startTimeoutMs: 20 });

    expect(r.exitCode).toBe(0);
    expect(stuck.ended).toBe(true);               // the stuck connection is closed: sshd tears the child down
    expect(working.commands).toEqual(['launcher']);
    expect(h.connect).toHaveBeenCalledTimes(2);
  });

  it('does not retry a command that had no stdin', async () => {
    const stuck = new FakeClient();
    stuck.onExec = () => { };
    h.connect.mockResolvedValue(stuck);

    const err = await sshExec(cfg, 'reboot', { startTimeoutMs: 20 }).catch(e => e);
    expect(err.code).toBe('SSH_EXEC_NO_REPLY');
    expect(err.message).toMatch(/network filter driver or security software/);
    expect(err.message).not.toMatch(/retried/);
    expect(h.connect).toHaveBeenCalledTimes(1);
  });
});
