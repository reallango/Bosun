import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ABORT_END_GRACE_MS, openStreamSession } from './stream';

const cancelCalls: string[] = [];
let current: FakeChannel | null = null;
/** Errors the next `exec` calls answer with, before one succeeds. */
let refusals: string[] = [];
let execs = 0;

vi.mock('./connection-pool', () => ({
  sshPool: {
    getConnection: async () => ({
      exec: (_command: string, cb: (err: Error | null, s: unknown) => void) => {
        execs++;
        const refusal = refusals.shift();
        if (refusal) cb(new Error(refusal), undefined); else cb(null, current);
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

class FakeChannel extends EventEmitter {
  writes: Buffer[] = [];
  ended = false;
  closed = false;
  destroyed = false;
  /** When set, `end()` emits `close` with this code after `endDelayMs`. */
  closeWith: number | null | undefined = undefined;
  endDelayMs = 100;
  write(chunk: Buffer): boolean { this.writes.push(Buffer.from(chunk)); return true; }
  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.closeWith !== undefined) setTimeout(() => this.emit('close', this.closeWith), this.endDelayMs);
  }
  signal(): void { /* recorded by cancelCalls instead */ }
  close(): void { this.closed = true; }
  destroy(): void { this.destroyed = true; }
}

const jobId = '00000000-0000-4000-8000-000000000003';

function open(signal: AbortSignal, opts: Record<string, unknown> = {}) {
  return openStreamSession('srv', 'shell', 'bootstrap', {
    platform: 'windows', idleTimeoutMs: 600_000, jobId, signal, ...opts,
  });
}

beforeEach(() => {
  cancelCalls.length = 0;
  refusals = [];
  execs = 0;
  current = new FakeChannel();
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); });

describe('a cancelled upload that ends stdin', () => {
  it('lets the script see the short input, clean up and exit, without killing it', async () => {
    current!.closeWith = 3;
    const controller = new AbortController();
    const session = await open(controller.signal, { onAbort: 'end-stdin' });
    controller.abort();
    expect(current!.ended).toBe(true);
    expect(cancelCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    const end = await session.done;
    expect(end).toMatchObject({ exitCode: 3, aborted: true, timedOut: false });
    expect(cancelCalls).toEqual([]);
  });

  it('kills the script after the grace period when it does not exit', async () => {
    const controller = new AbortController();
    const session = await open(controller.signal, { onAbort: 'end-stdin' });
    controller.abort();
    expect(current!.ended).toBe(true);
    // Nothing is killed during the grace period.
    await vi.advanceTimersByTimeAsync(ABORT_END_GRACE_MS - 1);
    expect(cancelCalls).toEqual([]);
    expect(current!.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelCalls.some(c => c.includes('taskkill.exe'))).toBe(true);
    expect(current!.closed).toBe(true);
    await vi.runAllTimersAsync();
    const end = await session.done;
    expect(end).toMatchObject({ exitCode: -1, aborted: true, timedOut: false });
  });

  it('ends stdin for a signal that was already aborted before the channel opened', async () => {
    current!.closeWith = 3;
    const controller = new AbortController();
    controller.abort();
    const session = await open(controller.signal, {
      onAbort: 'end-stdin', stdinPrefix: Buffer.from('12\nWrite-Output 1'),
    });
    // The Windows script prefix reached the channel before stdin was ended.
    expect(current!.writes.map(b => b.toString('utf8'))).toEqual(['12\nWrite-Output 1']);
    expect(current!.ended).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect((await session.done).aborted).toBe(true);
  });

  it('is used by endForAbort without marking the transfer aborted', async () => {
    current!.closeWith = 3;
    const session = await open(new AbortController().signal);
    session.endForAbort();
    await vi.advanceTimersByTimeAsync(100);
    const end = await session.done;
    expect(end).toMatchObject({ exitCode: 3, aborted: false });
  });
});

describe('the default abort', () => {
  it('still kills a download at once', async () => {
    const controller = new AbortController();
    const session = await open(controller.signal);
    controller.abort();
    expect(current!.ended).toBe(false);
    expect(cancelCalls.some(c => c.includes('taskkill.exe'))).toBe(true);
    expect(current!.closed).toBe(true);
    await vi.runAllTimersAsync();
    expect((await session.done).aborted).toBe(true);
  });

  it('kills an idle stream', async () => {
    const session = await open(new AbortController().signal, { idleTimeoutMs: 1_000 });
    session.touch();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(cancelCalls.some(c => c.includes('taskkill.exe'))).toBe(true);
    await vi.runAllTimersAsync();
    expect((await session.done).timedOut).toBe(true);
  });
});

describe('a host with no free session', () => {
  const full = '(SSH) Channel open failure: open failed';

  it('waits for one and then opens the stream', async () => {
    refusals = [full, full, full];
    const opening = open(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await opening).stream).toBe(current);
    expect(execs).toBe(4);
  });

  it('gives up after a few seconds with the host\'s own message', async () => {
    refusals = Array(20).fill(full);
    const opening = expect(open(new AbortController().signal)).rejects.toMatchObject({ code: 'STREAM_OPEN_FAILED', message: full });
    await vi.advanceTimersByTimeAsync(10_000);
    await opening;
    expect(execs).toBe(7);
  });

  it('retries nothing else, and nothing for a caller who left', async () => {
    refusals = ['Not connected'];
    await expect(open(new AbortController().signal)).rejects.toMatchObject({ message: 'Not connected' });
    expect(execs).toBe(1);
    const gone = new AbortController(); gone.abort();
    refusals = [full];
    await expect(open(gone.signal)).rejects.toMatchObject({ message: full });
    expect(execs).toBe(2);
  });
});
