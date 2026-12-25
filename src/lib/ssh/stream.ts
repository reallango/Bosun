/**
 * One SSH exec channel whose stdin and stdout are the two directions of a file transfer. Unlike `exec()`, nothing is
 * buffered: the caller writes the upload body into `stream` and reads the download body from it. An aborted request
 * closes the channel and stops the script's remote process group (the launcher recorded its pid for
 * `buildCancelInvocation`), so a cancelled download does not keep a `cat`/`tar` running on the host.
 */
import type { ClientChannel } from 'ssh2';
import { buildCancelInvocation } from '@/lib/widgets/runtime/script-run';
import { getAdapter } from '@/lib/os/registry';
import type { PlatformId } from '@/lib/os/platforms';
import { writeInPieces } from './pacing';
import { loadServerTarget, runOnServerId, sshPool } from './connection-pool';
import { assertShellAccountSafe, loadShellTarget, runOnShellTarget, type ShellTarget } from './shell-target';

export type StreamRunAs = 'shell' | 'service';

export class StreamError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 502, code = 'STREAM_FAILED') {
    super(message);
    this.name = 'StreamError';
    this.status = status;
    this.code = code;
  }
}

export interface StreamEnd {
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  /** Set when the connection itself went away (the transfer did run, so the caller must not retry it). */
  connectionLost?: boolean;
  error?: Error;
}

export interface StreamSession {
  stream: ClientChannel;
  /** Resolves when the remote process ends (or the channel is killed). Never rejects. */
  done: Promise<StreamEnd>;
  /** Reset the idle timer; call whenever bytes move in either direction. */
  touch(): void;
  /** Stop the remote process group and close the channel. Safe to call twice. */
  kill(): Promise<void>;
}

const START_TIMEOUT_MS = 20_000;
const KILL_GRACE_MS = 5_000;

/** The writable side of a channel: enough to write the Windows script prefix before the body. */
export interface PrefixChannel {
  write(chunk: Buffer): unknown;
  end(): unknown;
  on?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
}

/** A prefix being written: `done` is true once all of it went out, false if it was stopped first. */
export interface PrefixWrite { done: Promise<boolean>; cancel(): void }

const PREFIX_WRITTEN: PrefixWrite = { done: Promise.resolve(true), cancel: () => undefined };

/**
 * Write a Windows stream's script (`<decimal length>\n<script>`) to the channel before the body. The prefix is not
 * body: the route's byte counters and `maxBytes` never see it. A download ends the writable side after it, so the
 * bootstrap reads only the prefix and sees EOF.
 *
 * A Windows SSH server can drop a large stdin sent in one write (see ssh/pacing), so a Windows prefix is written in
 * paced pieces; `done` resolves when the whole prefix is out, which is what keeps the body's writes after it. On
 * POSIX the prefix (if any) is still one write and one end, as before.
 */
export function writeStreamPrefix(
  channel: PrefixChannel,
  prefix?: Buffer,
  endAfter = false,
  platform?: PlatformId,
): PrefixWrite {
  // The PowerShell family is the one that reads a script from stdin (and its server can drop a large one).
  if (prefix && prefix.length && getAdapter(platform ?? null).family === 'powershell') {
    return writeInPieces(channel, prefix, { end: endAfter });
  }
  if (prefix && prefix.length) channel.write(prefix);
  if (endAfter) channel.end();
  return PREFIX_WRITTEN;
}

export interface StreamOpenOptions {
  platform: PlatformId;
  idleTimeoutMs: number;
  jobId: string;
  signal?: AbortSignal;
  /**
   * Bytes to write to the channel before the body (a Windows stream's `<decimal length>\n<script>`). They are not
   * part of the body: the route's byte counters and `maxBytes` see only the upload or download bytes.
   */
  stdinPrefix?: Buffer;
  /** End the writable side after the prefix: a download sends no body (Windows bootstrap reads only the prefix). */
  endStdinAfterPrefix?: boolean;
}

/**
 * Open a stream channel. `command` is the launcher `buildStreamInvocation` made. On POSIX it keeps stdin free for the
 * body; on Windows it is the bootstrap and `stdinPrefix` carries the script. The caller owns `stream`: it writes
 * (upload) or reads (download), then calls `end()` on the writable side.
 */
export async function openStreamSession(
  serverId: string,
  as: StreamRunAs,
  command: string,
  opts: StreamOpenOptions,
): Promise<StreamSession> {
  let client;
  let cancelRun: (cmd: string) => Promise<unknown>;
  if (as === 'shell') {
    const shellTarget: ShellTarget = await loadShellTarget(serverId);
    await assertShellAccountSafe(shellTarget);
    client = await sshPool.getConnection(shellTarget.id, shellTarget.config);
    cancelRun = (cmd: string) => runOnShellTarget(shellTarget, cmd, { timeoutMs: 15_000 });
  } else {
    const target = await loadServerTarget(serverId);
    client = await sshPool.getConnection(target.id, target.config);
    cancelRun = (cmd: string) => runOnServerId(serverId, cmd, { timeoutMs: 15_000 });
  }

  const stream = await new Promise<ClientChannel>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new StreamError('The host did not start the stream in time', 504, 'STREAM_START_TIMEOUT'));
    }, START_TIMEOUT_MS);
    try {
      client.exec(command, (err, s) => {
        clearTimeout(timer);
        if (settled) { try { s?.close(); } catch { /* ignore */ } return; }
        settled = true;
        if (err) reject(new StreamError(err.message || 'The host refused the stream', 502, 'STREAM_OPEN_FAILED'));
        else resolve(s);
      });
    } catch (err) {
      clearTimeout(timer);
      settled = true;
      reject(new StreamError(err instanceof Error ? err.message : String(err), 502, 'STREAM_OPEN_FAILED'));
    }
  });

  let finished = false;
  let killed = false;
  let timedOut = false;
  let aborted = false;
  let connectionLost = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let prefixWriter: PrefixWrite | null = null;
  let resolveDone!: (end: StreamEnd) => void;
  const done = new Promise<StreamEnd>((resolve) => { resolveDone = resolve; });

  const finish = (exitCode: number, error?: Error) => {
    if (finished) return;
    finished = true;
    if (prefixWriter) { prefixWriter.cancel(); prefixWriter = null; }
    if (idleTimer) clearTimeout(idleTimer);
    if (graceTimer) clearTimeout(graceTimer);
    idleTimer = null;
    graceTimer = null;
    opts.signal?.removeEventListener('abort', onAbort);
    resolveDone({ exitCode, timedOut, aborted, connectionLost, ...(error ? { error } : {}) });
  };

  const kill = async (): Promise<void> => {
    if (killed) return;
    killed = true;
    if (prefixWriter) { prefixWriter.cancel(); prefixWriter = null; }
    try { stream.signal('KILL'); } catch { /* not every server supports it */ }
    try { stream.close(); } catch { /* ignore */ }
    // The pid file is written by the launcher; killing that process and its children stops tar/cat/cp too.
    try { void cancelRun(buildCancelInvocation(opts.platform, opts.jobId).command).catch(() => undefined); } catch { /* ignore */ }
    if (graceTimer) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      try { stream.destroy(); } catch { /* ignore */ }
      finish(-1);
    }, KILL_GRACE_MS);
  };

  function onAbort() {
    aborted = true;
    void kill();
  }
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      timedOut = true;
      void kill();
    }, Math.max(1_000, opts.idleTimeoutMs));
  };
  armIdle();

  stream.on('close', (code: number | null) => finish(typeof code === 'number' ? code : -1));
  stream.on('error', (err: Error) => { connectionLost = true; finish(-1, err); });

  // The prefix is the Windows script, never body: writing it must not move the body byte count. The caller writes the
  // body only after this resolves, so the body's bytes always follow the whole prefix; a download ends after it.
  if (!killed) {
    let writer: PrefixWrite;
    try {
      writer = writeStreamPrefix(stream, opts.stdinPrefix, opts.endStdinAfterPrefix, opts.platform);
    } catch (err) {
      try { stream.close(); } catch { /* ignore */ }
      finish(-1, err instanceof Error ? err : new Error(String(err)));
      throw new StreamError('The host did not accept the stream script', 502, 'STREAM_OPEN_FAILED');
    }
    prefixWriter = writer;
    const written = await writer.done;
    prefixWriter = null;
    if (!written && !killed) {
      // The channel closed or errored while the script was still being sent: the stream never started.
      throw new StreamError('The host did not accept the stream script', 502, 'STREAM_OPEN_FAILED');
    }
  }

  return { stream, done, touch: armIdle, kill };
}
