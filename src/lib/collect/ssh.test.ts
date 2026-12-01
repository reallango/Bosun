/**
 * exec() and streamLines() must always settle. A Windows OpenSSH server sometimes never
 * confirms the channel close we ask for on timeout/abort/size-cap, and waiting for that
 * 'close' event used to hang the whole request (server provisioning included).
 */
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { exec, streamLines } from './ssh';

const tick = () => new Promise(r => setImmediate(r));

class FakeStream extends EventEmitter {
  stderr = new EventEmitter();
  closed = 0;
  destroyed = 0;
  signals: string[] = [];
  sent: unknown;
  ended = false;

  /** Deliberately never emits 'close': that is the Windows OpenSSH behaviour under test. */
  close() { this.closed += 1; }
  destroy() { this.destroyed += 1; }
  signal(name: string) { this.signals.push(name); }
  end(data?: unknown) { this.ended = true; this.sent = data; }
}

class FakeClient extends EventEmitter {
  streams: FakeStream[] = [];
  commands: string[] = [];
  execError: Error | null = null;
  onExec?: (cb: (err: Error | null, stream?: FakeStream) => void, stream: FakeStream) => void;

  exec(command: string, a: unknown, b?: unknown) {
    const cb = (typeof a === 'function' ? a : b) as (err: Error | null, stream?: FakeStream) => void;
    const stream = new FakeStream();
    this.commands.push(command);
    this.streams.push(stream);
    if (this.execError) { cb(this.execError); return undefined; }
    if (this.onExec) this.onExec(cb, stream); else cb(null, stream);
    return stream;
  }
}

describe('exec settle safety', () => {
  it('returns stdout and the exit code when the channel closes normally', async () => {
    const client = new FakeClient();
    const p = exec(client as any, 'uptime', { timeoutMs: 5000 });
    const stream = client.streams[0];
    stream.emit('data', Buffer.from('up 3 days\n'));
    stream.emit('close', 0);
    expect(await p).toMatchObject({ stdout: 'up 3 days\n', exitCode: 0, timedOut: false, truncated: false, aborted: false });
    expect(stream.closed).toBe(0);
  });

  it('settles a timeout even when the channel close is never confirmed', async () => {
    const client = new FakeClient();
    const started = Date.now();
    const result = await exec(client as any, 'sleep 60', { timeoutMs: 10, graceMs: 30 });
    const elapsed = Date.now() - started;
    expect(result).toMatchObject({ timedOut: true, exitCode: 124 });
    expect(elapsed).toBeGreaterThanOrEqual(35);
    expect(elapsed).toBeLessThan(2000);
    const stream = client.streams[0];
    expect(stream.closed).toBeGreaterThan(0);
    expect(stream.signals).toContain('KILL');
    expect(stream.destroyed).toBeGreaterThan(0);
  });

  it('still reports a timeout when the close arrives during the grace period', async () => {
    const client = new FakeClient();
    const p = exec(client as any, 'sleep 60', { timeoutMs: 10, graceMs: 500 });
    const stream = client.streams[0];
    await new Promise(r => setTimeout(r, 20));
    stream.emit('close', 0);
    const result = await p;
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
  });

  it('ignores a late close and late output after the grace period settled the command', async () => {
    const client = new FakeClient();
    const result = await exec(client as any, 'sleep 60', { timeoutMs: 5, graceMs: 15 });
    const stream = client.streams[0];
    stream.emit('data', Buffer.from('late output'));
    stream.emit('close', 0);
    await tick();
    expect(result.stdout).toBe('');
    expect(result.exitCode).toBe(124);
  });

  it('caps the buffered output of a size-capped command but lets it run to the end', async () => {
    const client = new FakeClient();
    const streamed: string[] = [];
    const p = exec(client as any, 'apt-get upgrade', {
      timeoutMs: 5000, maxBytes: 4, onData: (text: string) => streamed.push(text),
    });
    const stream = client.streams[0];
    stream.emit('data', Buffer.from('0123456789'));
    stream.emit('data', Buffer.from('later output'));
    // Not killed: an upgrade that prints more than the cap must still finish.
    expect(stream.closed).toBe(0);
    stream.emit('close', 0);
    const result = await p;
    expect(result).toMatchObject({ truncated: true, timedOut: false, exitCode: 0, stdout: '' });
    expect(streamed.join('')).toBe('0123456789later output');
  });

  it('settles an aborted command through the same grace period', async () => {
    const client = new FakeClient();
    const controller = new AbortController();
    const p = exec(client as any, 'sleep 60', { timeoutMs: 5000, graceMs: 20, signal: controller.signal });
    controller.abort();
    const result = await p;
    expect(result).toMatchObject({ aborted: true, exitCode: -1 });
    expect(client.streams[0].closed).toBeGreaterThan(0);
  });

  it('resolves with connectionLost when the connection drops mid-command (so nothing is retried)', async () => {
    const client = new FakeClient();
    const p = exec(client as any, 'reboot', { timeoutMs: 5000 });
    client.streams[0].emit('data', Buffer.from('restarting\n'));
    client.emit('close');
    const result = await p;
    expect(result).toMatchObject({ connectionLost: true, exitCode: -1, timedOut: false, stdout: 'restarting\n' });
  });

  it('resolves with connectionLost when the connection reports an error mid-command', async () => {
    const client = new FakeClient();
    const p = exec(client as any, 'shutdown -r now', { timeoutMs: 5000 });
    client.emit('error', new Error('socket hang up'));
    expect(await p).toMatchObject({ connectionLost: true, exitCode: -1 });
  });

  it('rejects with SSH_CHANNEL_OPEN_FAILED when the channel cannot be opened (nothing ran)', async () => {
    const client = new FakeClient();
    client.execError = new Error('Channel open failure');
    await expect(exec(client as any, 'true')).rejects.toMatchObject({ code: 'SSH_CHANNEL_OPEN_FAILED' });
  });

  it('rejects with SSH_CHANNEL_OPEN_FAILED when the connection dies before the channel opened', async () => {
    const client = new FakeClient();
    client.onExec = () => { /* callback never fires: the connection is gone before the channel opened */ };
    const p = exec(client as any, 'true');
    client.emit('close');
    await expect(p).rejects.toMatchObject({ code: 'SSH_CHANNEL_OPEN_FAILED' });
  });

  it('only settles once: events after a lost connection change nothing', async () => {
    const client = new FakeClient();
    const p = exec(client as any, 'sleep 60', { timeoutMs: 5000 });
    client.emit('error', new Error('boom'));
    client.emit('close');
    client.streams[0].emit('close', 0);
    expect(await p).toMatchObject({ connectionLost: true });
    // Only the shared per-client watcher stays; nothing per command is left behind.
    expect(client.listenerCount('close')).toBeLessThanOrEqual(1);
    expect(client.listenerCount('error')).toBeLessThanOrEqual(1);
  });

  it('sends stdin when one is given', async () => {
    const client = new FakeClient();
    const p = exec(client as any, 'powershell.exe', { stdin: 'Write-Output hi' });
    client.streams[0].emit('close', 0);
    await p;
    expect(client.streams[0].sent).toBe('Write-Output hi');
  });
});

describe('streamLines settle safety', () => {
  it('streams lines and resolves with the exit code on a normal close', async () => {
    const client = new FakeClient();
    const lines: string[] = [];
    const run = streamLines(client as any, 'tail -f log', (line: string) => lines.push(String(line)), { timeoutMs: 5000 });
    const stream = client.streams[0];
    stream.emit('data', Buffer.from('one\r\ntwo\npartial'));
    stream.emit('close', 7);
    expect(await run.done).toMatchObject({ exitCode: 7, cancelled: false });
    expect(lines).toEqual(['one', 'two', 'partial']);
  });

  it('settles when the timeout close is never confirmed', async () => {
    const client = new FakeClient();
    const run = streamLines(client as any, 'tail -f log', () => {}, { timeoutMs: 10, graceMs: 20 });
    const started = Date.now();
    const result = await run.done;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result).toMatchObject({ exitCode: -1, cancelled: false });
    expect(client.streams[0].closed).toBeGreaterThan(0);
    expect(client.streams[0].destroyed).toBeGreaterThan(0);
  });

  it('settles when cancel() is called and the close is never confirmed', async () => {
    const client = new FakeClient();
    const run = streamLines(client as any, 'tail -f log', () => {}, { timeoutMs: 5000, graceMs: 20 });
    run.cancel();
    const result = await run.done;
    expect(result.cancelled).toBe(true);
    expect(client.streams[0].closed).toBeGreaterThan(0);
  });

  it('rejects when the connection closes mid-stream', async () => {
    const client = new FakeClient();
    const run = streamLines(client as any, 'tail -f log', () => {}, { timeoutMs: 5000 });
    client.emit('close');
    await expect(run.done).rejects.toThrow(/connection closed/i);
  });

  it('cancels a stream whose channel had not opened yet', async () => {
    const client = new FakeClient();
    client.onExec = (cb, stream) => setImmediate(() => cb(null, stream));
    const run = streamLines(client as any, 'tail -f log', () => {}, { timeoutMs: 5000, graceMs: 10 });
    run.cancel();
    const result = await run.done;
    expect(result.cancelled).toBe(true);
    expect(client.streams[0].closed).toBeGreaterThan(0);
  });
});
