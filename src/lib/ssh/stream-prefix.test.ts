import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStreamSession, writeStreamPrefix } from './stream';

const cancelCalls: string[] = [];
const execCalls: string[] = [];
let channelEnded = false;
let lastChannel: RecordingChannel | null = null;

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

/** The channel an openStreamSession gets: records what reaches the writable side, in order. */
class RecordingChannel extends EventEmitter {
  writes: Buffer[] = [];
  ended = false;
  write(chunk: Buffer) { this.writes.push(Buffer.from(chunk)); return true; }
  end() { this.ended = true; channelEnded = true; }
  signal() { return undefined; }
  close() { return undefined; }
  destroy() { return undefined; }
}

function fakeChannel() {
  lastChannel = new RecordingChannel();
  return lastChannel;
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

describe('a large Windows stream prefix', () => {
  const jobId = '00000000-0000-4000-8000-000000000004';
  const prefix = Buffer.from('x'.repeat(5000));

  beforeEach(() => { vi.useFakeTimers(); lastChannel = null; cancelCalls.length = 0; });
  afterEach(() => { vi.useRealTimers(); });

  it('is written in paced pieces, never over 2048 bytes, then ends', async () => {
    const c = new RecordingChannel();
    const writer = writeStreamPrefix(c, prefix, true, 'windows');
    expect(c.writes.length).toBe(1);
    expect(c.writes[0].length).toBe(2048);
    expect(c.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await writer.done).toBe(true);
    expect(c.writes.every(w => w.length <= 2048)).toBe(true);
    expect(Buffer.concat(c.writes).equals(prefix)).toBe(true);
    expect(c.ended).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is still one write on a POSIX host, however large', () => {
    const c = new RecordingChannel();
    const writer = writeStreamPrefix(c, prefix, false, 'linux');
    expect(c.writes).toEqual([prefix]);
    expect(c.ended).toBe(false);
    void writer.done;
  });

  it('keeps the body after the whole prefix (openStreamSession waits for it)', async () => {
    const p = openStreamSession('srv', 'shell', 'bootstrap', {
      platform: 'windows', idleTimeoutMs: 60_000, jobId, stdinPrefix: prefix,
    });
    let resolved = false;
    void p.then(() => { resolved = true; });
    await vi.advanceTimersByTimeAsync(10);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    const session = await p;
    expect(lastChannel).not.toBeNull();
    expect(Buffer.concat(lastChannel!.writes).equals(prefix)).toBe(true);
    expect(lastChannel!.ended).toBe(false);
    session.stream.write(Buffer.from('BODY'));
    expect(Buffer.concat(lastChannel!.writes).equals(Buffer.concat([prefix, Buffer.from('BODY')]))).toBe(true);
    await session.kill();
    await vi.runAllTimersAsync();
    await session.done;
  });

  it('ends the writable side after the prefix for a download', async () => {
    const p = openStreamSession('srv', 'shell', 'bootstrap', {
      platform: 'windows', idleTimeoutMs: 60_000, jobId, stdinPrefix: prefix, endStdinAfterPrefix: true,
    });
    await vi.advanceTimersByTimeAsync(100);
    const session = await p;
    expect(Buffer.concat(lastChannel!.writes).equals(prefix)).toBe(true);
    expect(lastChannel!.ended).toBe(true);
    await session.kill();
    await vi.runAllTimersAsync();
    await session.done;
  });

  it('stops a prefix still being written when the channel closes, and rejects the open', async () => {
    const p = openStreamSession('srv', 'shell', 'bootstrap', {
      platform: 'windows', idleTimeoutMs: 60_000, jobId, stdinPrefix: prefix,
    });
    const settled = p.then(() => null, (err: Error) => err);
    await vi.advanceTimersByTimeAsync(10);
    expect(lastChannel).not.toBeNull();
    const written = lastChannel!.writes.length;
    expect(written).toBeGreaterThan(0);
    lastChannel!.emit('close', -1);
    await vi.advanceTimersByTimeAsync(1000);
    const err = await settled;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/did not accept the stream script/);
    expect(lastChannel!.writes.length).toBe(written);
    expect(vi.getTimerCount()).toBe(0);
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
