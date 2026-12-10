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
}

const START_TIMEOUT_MS = 20_000;
const KILL_GRACE_MS = 5_000;

/**
 * Open a stream channel. `command` is the launcher `buildStreamInvocation` made: it keeps stdin free for the body.
 * The caller owns `stream`: it writes (upload) or reads (download), then calls `end()` on the writable side.
 */
export async function openStreamSession(
  serverId: string,
  as: StreamRunAs,
  command: string,
  opts: { platform: PlatformId; idleTimeoutMs: number; jobId: string; signal?: AbortSignal },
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
  let resolveDone!: (end: StreamEnd) => void;
  const done = new Promise<StreamEnd>((resolve) => { resolveDone = resolve; });

  const finish = (exitCode: number, error?: Error) => {
    if (finished) return;
    finished = true;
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

  return { stream, done, touch: armIdle, kill };
}
