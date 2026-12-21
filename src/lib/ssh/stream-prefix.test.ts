import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStreamSession, writeStreamPrefix } from './stream';

const cancelCalls: string[] = [];
const execCalls: string[] = [];
let channelEnded = false;

vi.mock('./connection-pool', () => ({
  sshPool: {
    getConnection: async () => ({
      exec: (command: string, cb: (err: Error | null, s: unknown) => void) => {
        execCalls.push(command);
        cb(null, fakeChannel());
      },
    }),
  },
  loadServerTarget: async () => ({ id: 'srv', config: {} }),
  runOnServerId: async (_id: string, command: string) => { cancelCalls.push(command); },
}));

vi.mock('./shell-target', () => ({
  loadShellTarget: async () => ({ id: 'srv', config: {} }),
  assertShellAccountSafe: async () => undefined,
  runOnShellTarget: async (_target: unknown, command: string) => { cancelCalls.push(command); },
}));

function fakeChannel() {
  const ch = new EventEmitter() as EventEmitter & Record<string, unknown>;
  ch.write = () => true;
  ch.end = () => { channelEnded = true; };
  ch.signal = () => undefined;
  ch.close = () => undefined;
  ch.destroy = () => undefined;
  return ch;
}

/** A channel stand-in that records what reaches the writable side, in order. */
function channel() {
  const writes: Buffer[] = [];
  let ended = false;
  return {
    writes, get ended() { return ended; },
    write(chunk: Buffer) { writes.push(Buffer.from(chunk)); return true; },
    end() { ended = true; },
  };
}

describe('the Windows stream prefix on a channel', () => {
  const prefix = Buffer.from('12\nWrite-Output 1');

  it('writes the prefix before the body', () => {
    const c = channel();
    writeStreamPrefix(c, prefix);
    c.write(Buffer.from('BODY'));
    expect(c.writes.map(b => b.toString('utf8'))).toEqual(['12\nWrite-Output 1', 'BODY']);
    expect(c.ended).toBe(false);
  });

  it('ends the writable side after the prefix for a download', () => {
    const c = channel();
    writeStreamPrefix(c, prefix, true);
    expect(c.writes).toEqual([prefix]);
    expect(c.ended).toBe(true);
  });

  it('writes nothing for a POSIX stream', () => {
    const c = channel();
    writeStreamPrefix(c, undefined, false);
    expect(c.writes).toEqual([]);
    expect(c.ended).toBe(false);
  });
});

describe('a Windows stream cancel', () => {
  beforeEach(() => {
    cancelCalls.length = 0;
    execCalls.length = 0;
    channelEnded = false;
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers(); });

  const jobId = '00000000-0000-4000-8000-000000000003';

  it('runs the PowerShell cancel command when the request aborts', async () => {
    const controller = new AbortController();
    const session = await openStreamSession('srv', 'shell', 'bootstrap', {
      platform: 'windows', idleTimeoutMs: 60_000, jobId, signal: controller.signal,
      stdinPrefix: Buffer.from('4\n1+1\n'), endStdinAfterPrefix: true,
    });
    controller.abort();
    await vi.runAllTimersAsync();
    expect(execCalls).toEqual(['bootstrap']);
    expect(cancelCalls.some(c => c.includes('taskkill.exe'))).toBe(true);
    expect(channelEnded).toBe(true);
    await session.done;
  });

  it('runs the PowerShell cancel command when the stream goes idle', async () => {
    const session = await openStreamSession('srv', 'shell', 'bootstrap', {
      platform: 'windows', idleTimeoutMs: 1_000, jobId, stdinPrefix: Buffer.from('4\n1+1\n'),
    });
    session.touch();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(cancelCalls.some(c => c.includes('taskkill.exe'))).toBe(true);
    await vi.runAllTimersAsync();
    expect((await session.done).timedOut).toBe(true);
  });
});
