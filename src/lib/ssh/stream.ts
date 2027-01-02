/**
 * One SSH exec channel whose stdin and stdout are the two directions of a file transfer. Unlike `exec()`, nothing is
 * buffered: the caller writes the upload body into `stream` and reads the download body from it. An aborted request
 * closes the channel and stops the script's remote process group (the launcher recorded its pid for
 * `buildCancelInvocation`), so a cancelled download does not keep a `cat`/`tar` running on the host.
 */
import type { ClientChannel } from 'ssh2';
import { buildCancelInvocation } from '@/lib/widgets/runtime/script-run';
import type { PlatformId } from '@/lib/os/platforms';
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
  /**
   * End the writable side so the remote script sees a short input and can remove its own temporary file, then kill it
   * if it has not exited after `ABORT_END_GRACE_MS`. Safe to call twice and after the session finished.
   */
  endForAbort(): void;
}

const START_TIMEOUT_MS = 20_000;
/**
 * sshd allows 10 sessions per connection (MaxSessions) and refuses the next one at once. Nothing has run then, so it is
 * safe to wait for a free one: a page of small pictures must not lose some of them because a few people look at it.
 */
const OPEN_RETRY_MS = [150, 300, 600, 1_000, 1_500, 2_000];
const NO_FREE_SESSION = /channel open failure/i;
const KILL_GRACE_MS = 5_000;
/** How long a cancelled upload's script gets to notice the short input, clean up and exit before it is killed. */
export const ABORT_END_GRACE_MS = 10_000;

/** The writable side of a channel: enough to write the Windows script prefix before the body. */
export interface PrefixChannel { write(chunk: Buffer): unknown; end(): unknown }

/**
 * Write a Windows stream's script (`<decimal length>\n<script>`) to the channel before the body. The prefix is not
 * body: the route's byte counters and `maxBytes` never see it. A download ends the writable side after it, so the
 * bootstrap reads only the prefix and sees EOF.
 */
export function writeStreamPrefix(channel: PrefixChannel, prefix?: Buffer, endAfter = false): void {
  if (prefix && prefix.length) channel.write(prefix);
  if (endAfter) channel.end();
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
  /**
   * What an aborted caller signal does. `'kill'` (default) stops the remote process group at once, as a cancelled
   * download wants. `'end-stdin'` ends the writable side so a receiving upload script sees a short input, removes its
   * own temporary file and exits; the channel is killed only if it has not exited after `ABORT_END_GRACE_MS`.
   */
  onAbort?: 'kill' | 'end-stdin';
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

  const openChannel = () => new Promise<ClientChannel>((resolve, reject) => {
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
  let stream: ClientChannel;
  for (let attempt = 0; ; attempt++) {
    try { stream = await openChannel(); break; } catch (err) {
      if (attempt >= OPEN_RETRY_MS.length || opts.signal?.aborted || !NO_FREE_SESSION.test((err as Error).message)) throw err;
      await new Promise(resolve => setTimeout(resolve, OPEN_RETRY_MS[attempt]));
    }
  }

  let finished = false;
  let killed = false;
  let timedOut = false;
  let aborted = false;
  let connectionLost = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let abortEndTimer: ReturnType<typeof setTimeout> | null = null;
  let endingForAbort = false;
  let resolveDone!: (end: StreamEnd) => void;
  const done = new Promise<StreamEnd>((resolve) => { resolveDone = resolve; });

  const finish = (exitCode: number, error?: Error) => {
    if (finished) return;
    finished = true;
    if (idleTimer) clearTimeout(idleTimer);
    if (graceTimer) clearTimeout(graceTimer);
    if (abortEndTimer) clearTimeout(abortEndTimer);
    idleTimer = null;
    graceTimer = null;
    abortEndTimer = null;
    opts.signal?.removeEventListener('abort', onAbort);
    resolveDone({ exitCode, timedOut, aborted, connectionLost, ...(error ? { error } : {}) });
  };

  const kill = async (): Promise<void> => {
    if (killed) return;
    killed = true;
    if (abortEndTimer) { clearTimeout(abortEndTimer); abortEndTimer = null; }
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

  // A cancelled upload must not leave its temporary file behind. Ending stdin lets the script see the short body, so
  // it deletes the file and exits (3); a script that does not answer within the grace period is killed as before.
  const endForAbort = (): void => {
    if (finished || killed) return;
    if (!endingForAbort) {
      endingForAbort = true;
      try { stream.end(); } catch { /* the channel is already gone */ }
    }
    if (abortEndTimer) return;
    abortEndTimer = setTimeout(() => {
      abortEndTimer = null;
      void kill();
    }, ABORT_END_GRACE_MS);
  };

  function onAbort() {
    aborted = true;
    if (opts.onAbort === 'end-stdin') endForAbort();
    else void kill();
  }
  // Register before the prefix write, but do not end stdin before the Windows script prefix reached the channel: an
  // upload's prefix is the script itself, so it must be written first. There is no await between these lines.
  if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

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

  // The prefix is the Windows script, never body: writing it must not move the body byte count. Writes are ordered,
  // so the route's body writes follow it.
  try {
    writeStreamPrefix(stream, opts.stdinPrefix, opts.endStdinAfterPrefix);
  } catch (err) {
    try { stream.close(); } catch { /* ignore */ }
    finish(-1, err instanceof Error ? err : new Error(String(err)));
    throw new StreamError('The host did not accept the stream script', 502, 'STREAM_OPEN_FAILED');
  }
  // An already-aborted signal fired no event, so act on it now that the prefix is in place.
  if (opts.signal?.aborted) onAbort();

  return { stream, done, touch: armIdle, kill, endForAbort };
}
