/**
 * exec() and streamLines() must always settle. A Windows OpenSSH server sometimes never
 * confirms the channel close we ask for on timeout/abort/size-cap, and waiting for that
 * 'close' event used to hang the whole request (server provisioning included).
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { exec, execRetrying, streamLines } from './ssh';
import { execScript, PS_STDIN_COMMAND, PS_STDIN_INNER, SCRIPT_ACK, SCRIPT_END_MARKER, SHELL_PROBE, parseShellProbe, isWrongShellResult } from './windows';

const tick = () => new Promise(r => setImmediate(r));

class FakeStream extends EventEmitter {
  stderr = new EventEmitter();
  closed = 0;
  destroyed = 0;
  signals: string[] = [];
  sent: unknown;
  ended = false;
  ends = 0;
  writes: Buffer[] = [];
  writeAccepts = true;

  /** Deliberately never emits 'close': that is the Windows OpenSSH behaviour under test. */
  close() { this.closed += 1; }
  destroy() { this.destroyed += 1; }
  signal(name: string) { this.signals.push(name); }
  write(chunk: Buffer) { this.writes.push(Buffer.from(chunk)); return this.writeAccepts; }
  end(data?: unknown) { this.ended = true; this.ends += 1; this.sent = data; }
}

class FakeClient extends EventEmitter {
  streams: FakeStream[] = [];
  commands: string[] = [];
  execError: Error | null = null;
  writeAccepts = true;
  onExec?: (cb: (err: Error | null, stream?: FakeStream) => void, stream: FakeStream) => void;

  exec(command: string, a: unknown, b?: unknown) {
    const cb = (typeof a === 'function' ? a : b) as (err: Error | null, stream?: FakeStream) => void;
    const stream = new FakeStream();
    stream.writeAccepts = this.writeAccepts;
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

describe('a Windows script sent on stdin', () => {
  /** A fake Windows host whose script channel stays open until the test answers it. */
  function scriptHost(defaultShell: 'cmd' | 'powershell' = 'cmd') {
    const client = new FakeClient();
    client.onExec = (cb, stream) => {
      cb(null, stream);
      if (client.commands[client.commands.length - 1] === SHELL_PROBE) {
        stream.emit('data', Buffer.from(defaultShell === 'cmd' ? 'C:\\Windows\\system32\\cmd.exe\r\n' : '%COMSPEC%\r\n'));
        stream.emit('close', 0);
      }
    };
    return client;
  }
  /** Let the DefaultShell probe settle and the script channel open. */
  const micro = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };
  const scriptStream = (client: FakeClient) => client.streams[client.streams.length - 1];
  const ACK_LINE = `${SCRIPT_ACK}\r\n`;

  it('writes the whole script in one write and ends only after the ack', async () => {
    const client = scriptHost();
    const { stdin } = execScript('Write-Output 1');
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin, timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    expect(stream.writes.length).toBe(1);
    expect(stream.writes[0].toString('utf8')).toBe(stdin);
    expect(stream.ended).toBe(false);
    stream.emit('data', Buffer.from(ACK_LINE));
    expect(stream.ends).toBe(1);
    expect(stream.sent).toBeUndefined();
    stream.emit('close', 0);
    const r = await p;
    expect(r).toMatchObject({ stdout: '', stderr: '', exitCode: 0 });
  });

  it('strips an ack split over several chunks, with CRLF', async () => {
    const client = scriptHost();
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    stream.emit('data', Buffer.from('#bosun-scr'));
    stream.emit('data', Buffer.from('ipt-received\r'));
    expect(stream.ended).toBe(false);
    stream.emit('data', Buffer.from('\n'));
    expect(stream.ended).toBe(true);
    stream.emit('data', Buffer.from('done\n'));
    stream.emit('close', 0);
    const r = await p;
    expect(r.stdout).toBe('done\n');
    expect(r.exitCode).toBe(0);
  });

  it('strips the ack and passes the output that came in the same chunk', async () => {
    const client = scriptHost();
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    stream.emit('data', Buffer.from(`${ACK_LINE}first\nsecond\n`));
    stream.emit('close', 0);
    expect((await p).stdout).toBe('first\nsecond\n');
  });

  it('accepts an ack with a bare LF and a script that prints nothing', async () => {
    const client = scriptHost();
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    stream.emit('data', Buffer.from(`${SCRIPT_ACK}\n`));
    expect(stream.ends).toBe(1);
    stream.emit('close', 0);
    expect(await p).toMatchObject({ stdout: '', exitCode: 0 });
  });

  it('never shows the ack to onData or counts it against maxBytes', async () => {
    const client = scriptHost();
    const seen: string[] = [];
    const p = exec(client as any, PS_STDIN_COMMAND, {
      stdin: 'script', timeoutMs: 5000, maxBytes: 4, onData: (text: string, isErr: boolean) => { if (!isErr) seen.push(text); },
    });
    await micro();
    const stream = scriptStream(client);
    stream.emit('data', Buffer.from(`${ACK_LINE}0123456789`));
    stream.emit('close', 0);
    const r = await p;
    // 10 bytes of real output: over the cap, so the ack was not counted (it would have made it 30).
    expect(seen.join('')).toBe('0123456789');
    expect(r).toMatchObject({ stdout: '', truncated: true });
  });

  it('does not strip the same text when the script prints it later', async () => {
    const client = scriptHost();
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    stream.emit('data', Buffer.from(`${ACK_LINE}before\n`));
    stream.emit('data', Buffer.from(`${SCRIPT_ACK}\nafter\n`));
    stream.emit('close', 0);
    expect((await p).stdout).toBe(`before\n${SCRIPT_ACK}\nafter\n`);
  });

  it('surfaces exit 97 and its stderr when the script did not arrive completely', async () => {
    const client = scriptHost();
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    // The launcher's own failure: no ack, one line of stderr, then it exits.
    stream.stderr.emit('data', Buffer.from('bosun: the script did not arrive completely\r\n'));
    expect(stream.ends).toBe(1);
    stream.emit('close', 97);
    const r = await p;
    expect(r).toMatchObject({ stdout: '', exitCode: 97 });
    expect(r.stderr).toContain('the script did not arrive completely');
  });

  it('passes a wrong shell\'s error through and ends the channel at once', async () => {
    // The host says its DefaultShell is PowerShell, but cmd.exe runs the inner form and cannot parse it.
    const client = scriptHost('powershell');
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    // cmd.exe running the inner form: its error goes to stderr, its stdout (if any) is not an ack.
    stream.stderr.emit('data', Buffer.from("'try' is not recognized as an internal or external command,\r\n"));
    expect(stream.ends).toBe(1);
    stream.emit('close', 1);
    const r = await p;
    expect(r).toMatchObject({ stdout: '', exitCode: 1 });
    expect(r.stderr).toContain("'try' is not recognized");
  });

  it('keeps waiting for the ack through CLIXML progress on stderr', async () => {
    const client = scriptHost();
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    // Autoloading a module on an account's first run writes progress as CLIXML before the launcher has read anything.
    stream.stderr.emit('data', Buffer.from('#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><S N="Activity">Preparing modules for first use.</S></Obj></Objs>\r\n'));
    expect(stream.ends).toBe(0);
    stream.emit('data', Buffer.from(`${ACK_LINE}done\n`));
    expect(stream.ends).toBe(1);
    stream.emit('close', 0);
    const r = await p;
    expect(r.stdout).toBe('done\n');
    expect(r.stderr).toContain('Preparing modules for first use');
    expect(r.exitCode).toBe(0);
  });

  it('sends the end of input 3 s after stderr without an ack, and still strips a late ack', async () => {
    vi.useFakeTimers();
    try {
      const client = scriptHost();
      const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 60000 });
      await micro();
      const stream = scriptStream(client);
      stream.stderr.emit('data', Buffer.from('#< CLIXML\r\n<Objs>Preparing modules for first use.</Objs>\r\n'));
      await vi.advanceTimersByTimeAsync(2999);
      expect(stream.ends).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(stream.ends).toBe(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(stream.ends).toBe(1);
      stream.emit('data', Buffer.from(`${ACK_LINE}done\n`));
      expect(stream.ends).toBe(1);
      stream.emit('close', 0);
      expect((await p).stdout).toBe('done\n');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('ends the input at once on a wrong-shell error, without waiting out the stderr grace, and retries once', async () => {
    vi.useFakeTimers();
    try {
      // A PowerShell DefaultShell that becomes cmd.exe: the inner form fails to parse, and cmd.exe then waits for an
      // end of input it would never get from the timeout alone.
      const client = new FakeClient();
      let shell: 'cmd' | 'powershell' = 'powershell';
      const scripts: FakeStream[] = [];
      client.onExec = (cb, stream) => {
        const cmd = client.commands[client.commands.length - 1];
        cb(null, stream);
        if (cmd === SHELL_PROBE) {
          stream.emit('data', Buffer.from(shell === 'cmd' ? 'C:\\Windows\\system32\\cmd.exe\r\n' : '%COMSPEC%\r\n'));
          stream.emit('close', 0);
          return;
        }
        scripts.push(stream);
        if (cmd === PS_STDIN_COMMAND) {
          stream.emit('data', Buffer.from(`${ACK_LINE}ok\n`));
          stream.emit('close', 0);
          return;
        }
        const end = stream.end.bind(stream);
        stream.end = (data?: unknown) => { end(data); shell = 'cmd'; stream.emit('close', 1); };
        stream.stderr.emit('data', Buffer.from("'try' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n"));
      };
      const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 60000 });
      await micro();
      expect(scripts[0].ends).toBe(1); // ended on the error itself, no 3 s wait
      const r = await p;
      expect(r).toMatchObject({ stdout: 'ok\n', exitCode: 0 });
      expect(client.commands).toEqual([SHELL_PROBE, PS_STDIN_INNER, SHELL_PROBE, PS_STDIN_COMMAND]);
      expect(scripts.length).toBe(2); // the script ran once, on the retry
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('clears the stderr grace timer on the ack, on close, on timeout and on abort', async () => {
    vi.useFakeTimers();
    const CLIXML = Buffer.from('#< CLIXML\r\n<Objs>Preparing modules for first use.</Objs>\r\n');
    try {
      const acked = scriptHost();
      const pa = exec(acked as any, PS_STDIN_COMMAND, { stdin: 's', timeoutMs: 60000 });
      await micro();
      const sa = scriptStream(acked);
      expect(vi.getTimerCount()).toBe(1); // the command's own timeout
      sa.stderr.emit('data', CLIXML);
      expect(vi.getTimerCount()).toBe(2);
      sa.emit('data', Buffer.from(ACK_LINE));
      expect(vi.getTimerCount()).toBe(1);
      sa.emit('close', 0);
      await pa;
      expect(vi.getTimerCount()).toBe(0);

      const closed = scriptHost();
      const pc = exec(closed as any, PS_STDIN_COMMAND, { stdin: 's', timeoutMs: 60000 });
      await micro();
      const sc = scriptStream(closed);
      sc.stderr.emit('data', CLIXML);
      expect(vi.getTimerCount()).toBe(2);
      sc.emit('close', 0);
      await pc;
      expect(vi.getTimerCount()).toBe(0);

      const timedOut = scriptHost();
      const pt = exec(timedOut as any, PS_STDIN_COMMAND, { stdin: 's', timeoutMs: 100, graceMs: 10 });
      await micro();
      scriptStream(timedOut).stderr.emit('data', CLIXML);
      await vi.advanceTimersByTimeAsync(200);
      expect(await pt).toMatchObject({ timedOut: true, exitCode: 124 });
      expect(vi.getTimerCount()).toBe(0);

      const aborted = scriptHost();
      const controller = new AbortController();
      const pab = exec(aborted as any, PS_STDIN_COMMAND, { stdin: 's', timeoutMs: 60000, graceMs: 10, signal: controller.signal });
      await micro();
      scriptStream(aborted).stderr.emit('data', CLIXML);
      controller.abort();
      await vi.advanceTimersByTimeAsync(20);
      expect(await pab).toMatchObject({ aborted: true, exitCode: -1 });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('passes unexpected stdout through unchanged and ends, without waiting for the timeout', async () => {
    const client = scriptHost();
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 60000 });
    await micro();
    const stream = scriptStream(client);
    stream.emit('data', Buffer.from('not the ack'));
    expect(stream.ends).toBe(1);
    expect(stream.sent).toBeUndefined();
    stream.emit('close', 0);
    expect((await p).stdout).toBe('not the ack');
  });

  it('flushes a held partial first line when the channel closes before the ack', async () => {
    const client = scriptHost();
    const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    stream.emit('data', Buffer.from('#bosun-scr'));
    stream.emit('close', 0);
    const r = await p;
    expect(r.stdout).toBe('#bosun-scr');
    expect(stream.ends).toBe(0);
  });

  it('times out before the ack without writing or ending after the close', async () => {
    vi.useFakeTimers();
    try {
      const client = scriptHost();
      const p = exec(client as any, PS_STDIN_COMMAND, { stdin: 'script', timeoutMs: 25, graceMs: 10 });
      await vi.advanceTimersByTimeAsync(25);
      const stream = scriptStream(client);
      stream.emit('data', Buffer.from('#bosun-scr'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(stream.writes.length).toBe(1);
      expect(stream.ends).toBe(0);
      const r = await p;
      expect(r).toMatchObject({ timedOut: true, exitCode: 124, stdout: '#bosun-scr' });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('aborts before the ack without writing or ending after the close', async () => {
    vi.useFakeTimers();
    try {
      const client = scriptHost();
      const controller = new AbortController();
      const p = exec(client as any, PS_STDIN_COMMAND, {
        stdin: 'script', timeoutMs: 60000, graceMs: 10, signal: controller.signal,
      });
      await vi.advanceTimersByTimeAsync(15);
      controller.abort();
      await vi.advanceTimersByTimeAsync(1000);
      const stream = scriptStream(client);
      expect(stream.writes.length).toBe(1);
      expect(stream.ends).toBe(0);
      expect(await p).toMatchObject({ aborted: true, exitCode: -1 });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('leaves a Linux command alone: one end(data) however large the stdin', async () => {
    const client = new FakeClient();
    const stdin = 'x'.repeat(5000);
    const p = exec(client as any, 'cat > /tmp/script.sh', { stdin, timeoutMs: 5000 });
    const stream = client.streams[0];
    expect(stream.writes).toEqual([]);
    expect(stream.sent).toBe(stdin);
    expect(stream.ends).toBe(1);
    stream.emit('close', 0);
    await p;
  });

  it('ends the launcher\'s channel immediately when it has no stdin to wait for', async () => {
    const client = scriptHost();
    const p = exec(client as any, PS_STDIN_COMMAND, { timeoutMs: 5000 });
    await micro();
    const stream = scriptStream(client);
    expect(stream.writes).toEqual([]);
    expect(stream.ends).toBe(1);
    stream.emit('close', 0);
    await p;
  });

  it('still reports stdinPending when the script channel never opened', async () => {
    const client = new FakeClient();
    client.onExec = (cb, stream) => {
      if (client.commands[client.commands.length - 1] !== SHELL_PROBE) return; // the script's reply never comes
      cb(null, stream);
      stream.emit('data', Buffer.from('C:\\Windows\\system32\\cmd.exe\r\n'));
      stream.emit('close', 0);
    };
    const err = await exec(client as any, PS_STDIN_COMMAND, { stdin: 'a'.repeat(5000), timeoutMs: 5000, startTimeoutMs: 20 }).catch(e => e);
    expect(err.code).toBe('SSH_EXEC_NO_REPLY');
    expect(err.stdinPending).toBe(true);
  });

  it('appends the end marker to every script and keeps the launcher free of double quotes and percent signs', () => {
    expect(execScript('Write-Output 1').stdin.endsWith(`${SCRIPT_END_MARKER}\n`)).toBe(true);
    expect(PS_STDIN_INNER.startsWith('try')).toBe(true);
    expect(PS_STDIN_INNER).toContain(`-ceq '${SCRIPT_END_MARKER}'`);
    // No New-Object: the launcher must not need a module autoload (and its CLIXML progress) before its ack.
    expect(PS_STDIN_INNER).toContain('$bosunIn=[Collections.ArrayList]::new()');
    expect(PS_STDIN_INNER).not.toContain('New-Object');
    expect(PS_STDIN_INNER).toContain(`WriteLine('${SCRIPT_ACK}')`);
    expect(PS_STDIN_INNER).not.toContain('"');
    expect(PS_STDIN_INNER).not.toContain('%');
    expect(PS_STDIN_COMMAND.startsWith('@powershell.exe')).toBe(true);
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

  it('cancels a stream whose channel had not opened yet, and closes the channel if it arrives', async () => {
    const client = new FakeClient();
    client.onExec = (cb, stream) => setImmediate(() => cb(null, stream));
    const run = streamLines(client as any, 'tail -f log', () => {}, { timeoutMs: 5000, graceMs: 10 });
    run.cancel();
    const result = await run.done;
    expect(result.cancelled).toBe(true);
    await new Promise(r => setImmediate(r));   // the late reply must not be left running
    expect(client.streams[0].closed).toBeGreaterThan(0);
  });
});

describe('exec start deadlines (a host-side stall)', () => {
  // A host can withhold the reply to the exec request (seen with a network filter driver installed),
  // and a script fed on stdin waits for stdin: without these deadlines nothing ever settles.
  it('runs the timeout from the call, not from the reply, when the server never answers', async () => {
    const client = new FakeClient();
    client.onExec = () => { /* the reply never comes */ };
    const started = Date.now();
    const result = await exec(client as any, 'shutdown /r', { timeoutMs: 10, startTimeoutMs: 0 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result).toMatchObject({ timedOut: true, exitCode: 124 });
  });

  it('rejects with SSH_EXEC_NO_REPLY and stdinPending when the script was never sent', async () => {
    const client = new FakeClient();
    client.onExec = () => { /* the reply never comes */ };
    const started = Date.now();
    const err = await exec(client as any, 'launcher', { stdin: 'Write-Output 1', timeoutMs: 5000, startTimeoutMs: 20 }).catch(e => e);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(err.code).toBe('SSH_EXEC_NO_REPLY');
    expect(err.stdinPending).toBe(true);
    expect(err.message).toMatch(/never started it .*network filter driver or security software/);
  });

  it('never claims stdinPending for a command that had no stdin', async () => {
    const client = new FakeClient();
    client.onExec = () => { };
    const err = await exec(client as any, 'uptime', { timeoutMs: 5000, startTimeoutMs: 20 }).catch(e => e);
    expect(err.code).toBe('SSH_EXEC_NO_REPLY');
    expect(err.stdinPending).toBe(false);
  });

  it('closes a channel whose reply arrives after the command settled', async () => {
    const client = new FakeClient();
    client.onExec = (cb, stream) => setTimeout(() => cb(null, stream), 60);
    const err = await exec(client as any, 'launcher', { stdin: 'script', timeoutMs: 5000, startTimeoutMs: 10 }).catch(e => e);
    expect(err.code).toBe('SSH_EXEC_NO_REPLY');
    await new Promise(r => setTimeout(r, 100));
    expect(client.streams[0].closed).toBeGreaterThan(0);
    expect(client.streams[0].signals).toContain('KILL');
  });
});

describe('execRetrying', () => {
  const stuck = () => {
    const c = new FakeClient();
    c.onExec = () => { /* no reply */ };
    return c;
  };
  const answering = () => {
    const c = new FakeClient();
    c.onExec = (cb, stream) => { cb(null, stream); stream.emit('close', 0); };
    return c;
  };

  it('retries once on a fresh connection when the script never got its stdin', async () => {
    const first = stuck();
    const second = answering();
    let reconnects = 0;
    const r = await execRetrying(first as any, 'launcher', { stdin: 'script', timeoutMs: 5000, startTimeoutMs: 10 }, async () => {
      reconnects += 1;
      return second as any;
    });
    expect(r.exitCode).toBe(0);
    expect([...first.commands, ...second.commands]).toEqual(['launcher', 'launcher']);
    expect(reconnects).toBe(1);
  });

  it('never retries a command that had no stdin: it may already be running', async () => {
    let reconnects = 0;
    const err = await execRetrying(stuck() as any, 'reboot', { timeoutMs: 5000, startTimeoutMs: 10 }, async () => {
      reconnects += 1;
      return answering() as any;
    }).catch(e => e);
    expect(err.code).toBe('SSH_EXEC_NO_REPLY');
    expect(reconnects).toBe(0);
  });

  it('retries a channel that could not be opened, even without stdin (nothing ran)', async () => {
    const first = new FakeClient();
    first.execError = new Error('Channel open failure');
    const second = answering();
    const r = await execRetrying(first as any, 'uptime', { timeoutMs: 5000 }, async () => second as any);
    expect(r.exitCode).toBe(0);
    expect(second.commands).toEqual(['uptime']);
  });

  it('says it was retried when the fresh connection stalls as well', async () => {
    const second = stuck();
    const err = await execRetrying(stuck() as any, 'launcher', { stdin: 'script', timeoutMs: 5000, startTimeoutMs: 10 }, async () => second as any)
      .catch(e => e);
    expect(err.code).toBe('SSH_EXEC_NO_REPLY');
    expect(err.message).toMatch(/retried once on a new connection/);
  });

  it('does not retry a command whose connection was lost mid-run', async () => {
    const first = new FakeClient();
    let reconnects = 0;
    const p = execRetrying(first as any, 'reboot', { timeoutMs: 5000 }, async () => { reconnects += 1; return answering() as any; });
    first.emit('close');
    expect(await p).toMatchObject({ connectionLost: true });
    expect(reconnects).toBe(0);
  });
});

/** A fake host: answers the DefaultShell probe with `probeAnswer` and every other command with "ok". */
function shellHost(probeAnswer: string | Error) {
  const client = new FakeClient();
  client.onExec = (cb, stream) => {
    const cmd = client.commands[client.commands.length - 1];
    if (cmd === SHELL_PROBE && probeAnswer instanceof Error) { cb(probeAnswer); return; }
    cb(null, stream);
    setImmediate(() => {
      if (cmd === SHELL_PROBE) {
        stream.emit('data', Buffer.from(probeAnswer as string));
      } else {
        stream.emit('data', Buffer.from('ok'));
      }
      stream.emit('close', 0);
    });
  };
  return client;
}

describe('Windows DefaultShell', () => {
  it('reads the probe: cmd.exe expands %COMSPEC%, PowerShell prints it unchanged', () => {
    expect(parseShellProbe('C:\\Windows\\system32\\cmd.exe\r\n')).toBe('cmd');
    expect(parseShellProbe('%COMSPEC%\r\n')).toBe('powershell');
    expect(parseShellProbe('')).toBeNull();
    // The inner part is exactly what the full launcher passes to -Command.
    expect(PS_STDIN_COMMAND.endsWith(`-Command "${PS_STDIN_INNER}"`)).toBe(true);
  });

  it('gives a host whose DefaultShell is PowerShell only the inner part, and asks once per connection', async () => {
    const client = shellHost('%COMSPEC%\r\n');
    expect((await exec(client as any, PS_STDIN_COMMAND, { stdin: 'Write-Output 1', timeoutMs: 5000 })).stdout).toBe('ok');
    await exec(client as any, PS_STDIN_COMMAND, { stdin: 'Write-Output 2', timeoutMs: 5000 });
    expect(client.commands).toEqual([SHELL_PROBE, PS_STDIN_INNER, PS_STDIN_INNER]);
    // The script still travels on stdin (the launcher's end of input waits for its ack).
    expect(client.streams[1].writes.map(b => b.toString('utf8')).join('')).toBe('Write-Output 1');
  });

  it('keeps the full launcher for cmd.exe, and never probes for other commands', async () => {
    const client = shellHost('C:\\Windows\\system32\\cmd.exe\r\n');
    await exec(client as any, 'uptime', { timeoutMs: 5000 });
    await exec(client as any, PS_STDIN_COMMAND, { stdin: 'x', timeoutMs: 5000 });
    await exec(client as any, PS_STDIN_COMMAND, { stdin: 'y', timeoutMs: 5000 });
    expect(client.commands).toEqual(['uptime', SHELL_PROBE, PS_STDIN_COMMAND, PS_STDIN_COMMAND]);
  });

  it('falls back to the cmd.exe form when the probe fails, and asks again next time', async () => {
    const client = shellHost(new Error('channel broke'));
    await exec(client as any, PS_STDIN_COMMAND, { stdin: 'x', timeoutMs: 5000 }).catch(() => null);
    await exec(client as any, PS_STDIN_COMMAND, { stdin: 'y', timeoutMs: 5000 }).catch(() => null);
    expect(client.commands).toEqual([SHELL_PROBE, PS_STDIN_COMMAND, SHELL_PROBE, PS_STDIN_COMMAND]);
  });
});

/**
 * A fake Windows host whose DefaultShell can change while the connection stays open. It answers like the real ones
 * (Windows Server 2025): the wrong form fails before running anything, with these errors and exit code 1.
 */
function changingHost(initial: 'cmd' | 'powershell') {
  const host = { shell: initial, ran: 0, client: new FakeClient() };
  host.client.onExec = (cb, stream) => {
    const cmd = host.client.commands[host.client.commands.length - 1];
    cb(null, stream);
    setImmediate(() => {
      let code = 0;
      if (cmd === SHELL_PROBE) stream.emit('data', Buffer.from(host.shell === 'cmd' ? 'C:\\Windows\\system32\\cmd.exe\r\n' : '%COMSPEC%\r\n'));
      else if (cmd === PS_STDIN_COMMAND && host.shell === 'powershell') {
        stream.stderr.emit('data', Buffer.from('At line:1 char:1\r\n+ @powershell.exe -NoLogo -NoProfile ...\r\n    + CategoryInfo          : ParserError: (:) [], ParentContainsErrorRecordException\r\n'));
        code = 1;
      } else if (cmd === PS_STDIN_INNER && host.shell === 'cmd') {
        stream.stderr.emit('data', Buffer.from("'try' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n"));
        code = 1;
      } else { host.ran += 1; stream.emit('data', Buffer.from('ok')); }
      stream.emit('close', code);
    });
  };
  return host;
}

describe('Windows DefaultShell changing under an open connection', () => {
  it('cmd -> PowerShell: recognises the parse error, asks again and runs the script once', async () => {
    const host = changingHost('cmd');
    await exec(host.client as any, PS_STDIN_COMMAND, { stdin: 'a', timeoutMs: 5000 });
    host.shell = 'powershell';
    const r = await exec(host.client as any, PS_STDIN_COMMAND, { stdin: 'b', timeoutMs: 5000 });
    expect(r).toMatchObject({ stdout: 'ok', exitCode: 0 });
    expect(host.ran).toBe(2);
    expect(host.client.commands).toEqual([SHELL_PROBE, PS_STDIN_COMMAND, PS_STDIN_COMMAND, SHELL_PROBE, PS_STDIN_INNER]);
    // The new answer is kept for the next script.
    await exec(host.client as any, PS_STDIN_COMMAND, { stdin: 'c', timeoutMs: 5000 });
    expect(host.client.commands.slice(-1)).toEqual([PS_STDIN_INNER]);
  });

  it('PowerShell -> cmd: recognises "try is not recognized", asks again and runs the script once', async () => {
    const host = changingHost('powershell');
    await exec(host.client as any, PS_STDIN_COMMAND, { stdin: 'a', timeoutMs: 5000 });
    host.shell = 'cmd';
    const r = await exec(host.client as any, PS_STDIN_COMMAND, { stdin: 'b', timeoutMs: 5000 });
    expect(r).toMatchObject({ stdout: 'ok', exitCode: 0 });
    expect(host.ran).toBe(2);
    expect(host.client.commands).toEqual([SHELL_PROBE, PS_STDIN_INNER, PS_STDIN_INNER, SHELL_PROBE, PS_STDIN_COMMAND]);
    // The retry sends the script again on stdin.
    expect(host.client.streams[4].writes.map(b => b.toString('utf8')).join('')).toBe('b');
  });

  it('never retries a script that ran and failed on its own', () => {
    // A script's own error (exit 1, a message, maybe mentioning try or @powershell.exe) is not a shell mismatch.
    expect(isWrongShellResult('cmd', { stdout: 'partial', stderr: 'ParserError @powershell.exe', exitCode: 1 })).toBe(false);
    expect(isWrongShellResult('powershell', { stdout: '', stderr: "'try' is not recognized", exitCode: 0 })).toBe(false);
    expect(isWrongShellResult('powershell', { stdout: '', stderr: 'ParserError near try {', exitCode: 1 })).toBe(false);
    expect(isWrongShellResult('cmd', { stdout: '', stderr: 'Get-Thing failed', exitCode: 1 })).toBe(false);
    expect(isWrongShellResult(null, { stdout: '', stderr: '+ @powershell.exe -NoLogo\r\n+ CategoryInfo : ParserError', exitCode: 1 })).toBe(true);
    expect(isWrongShellResult('cmd', { stdout: '', stderr: '+ @powershell.exe\r\nParserError', exitCode: 1, timedOut: true })).toBe(false);
  });
});
