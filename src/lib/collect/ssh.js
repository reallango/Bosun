'use strict';

/**
 * Small ssh2 helpers shared by poller.js, ws-server.js and the Next.js server.
 *
 * - connect(): one client per host; callers keep it open and multiplex exec
 *   channels over it instead of reconnecting per command.
 * - Host keys are pinned trust-on-first-use: the first fingerprint seen is
 *   stored (via onNewFingerprint) and later connections with a different key
 *   are refused.
 * - exec(): output size cap and a timeout that closes the channel (the
 *   connection stays up). A channel close the server never confirms settles
 *   anyway after a short grace period (see CLOSE_GRACE_MS).
 * - A channel that cannot be opened rejects with code SSH_CHANNEL_OPEN_FAILED
 *   (nothing ran: safe to retry); a connection that dies mid-command resolves
 *   with `connectionLost: true`, so a caller never re-runs a command that may
 *   already have taken effect (a reboot, an upgrade).
 */

const crypto = require('crypto');

const windows = require('./windows');

function loadSsh2() {
  // Required lazily so this module can be imported where ssh2 is unused (tests).
  return require('ssh2');
}

function fingerprint(keyBuffer) {
  return 'SHA256:' + crypto.createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, '');
}

/** Same scheme as src/lib/crypto/keys.ts (AES-256-GCM, PBKDF2-derived key). */
function decryptSecret(encryptedBase64, masterKey) {
  const key = crypto.pbkdf2Sync(masterKey, 'bosun-ssh-key-encryption', 100000, 32, 'sha256');
  const combined = Buffer.from(encryptedBase64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, combined.subarray(0, 16));
  decipher.setAuthTag(combined.subarray(16, 32));
  return decipher.update(combined.subarray(32), undefined, 'utf8') + decipher.final('utf8');
}

class HostKeyMismatchError extends Error {
  constructor(host, expected, actual) {
    super(`Host key for ${host} changed (expected ${expected}, got ${actual}). Clear the stored fingerprint in server settings if this is expected.`);
    this.name = 'HostKeyMismatchError';
    this.code = 'HOST_KEY_MISMATCH';
  }
}

/**
 * Open an SSH connection.
 * opts: { host, port, username, privateKey?, passphrase?, password?,
 *         expectedFingerprint?, onNewFingerprint?(fp), readyTimeout?, keepaliveInterval? }
 */
function connect(opts) {
  const { Client } = loadSsh2();
  return new Promise((resolve, reject) => {
    const client = new Client();
    let mismatch = null;
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve(value);
    };
    client.on('ready', () => done(null, client));
    client.on('error', err => {
      done(mismatch || err);
    });
    client.on('close', () => done(mismatch || new Error('Connection closed before ready')));
    client.connect({
      host: opts.host,
      port: opts.port || 22,
      username: opts.username,
      privateKey: opts.privateKey,
      passphrase: opts.passphrase,
      password: opts.password,
      readyTimeout: opts.readyTimeout || 10000,
      keepaliveInterval: opts.keepaliveInterval ?? 30000,
      keepaliveCountMax: 3,
      hostVerifier: (key) => {
        const fp = fingerprint(key);
        if (opts.expectedFingerprint && opts.expectedFingerprint !== fp) {
          mismatch = new HostKeyMismatchError(opts.host, opts.expectedFingerprint, fp);
          return false;
        }
        if (!opts.expectedFingerprint && typeof opts.onNewFingerprint === 'function') {
          try { opts.onNewFingerprint(fp); } catch { /* best effort */ }
        }
        return true;
      },
    });
  });
}

/**
 * How long to wait for the server to confirm a channel close we asked for. A Windows
 * OpenSSH server sometimes never sends the close confirmation, and the channel's 'close'
 * event is the only thing that used to settle the command: the whole request (server
 * provisioning, a poll) then hung forever. After this, the command settles regardless.
 */
const CLOSE_GRACE_MS = 5000;

/** Set on the error exec() rejects with when no channel was opened: safe to retry, the command never ran. */
const CHANNEL_OPEN_FAILED = 'SSH_CHANNEL_OPEN_FAILED';

/**
 * How long to wait for the server's reply to the exec request itself. ssh2 only calls back once the
 * server answers, and a host-side stall (a network filter driver, security software, a Windows
 * OpenSSH server that waits for the child) can hold that reply back indefinitely (see exec()).
 */
const EXEC_START_TIMEOUT_MS = 15000;

/** Set on the error exec() rejects with when the server never answered the exec request. */
const NO_REPLY = 'SSH_EXEC_NO_REPLY';

/**
 * How long a Windows launcher may stay silent on stdout after it wrote to stderr before its end of input is sent
 * anyway. A launcher can write harmless stderr first (CLIXML progress such as "Preparing modules for first use"
 * from a module autoload), and the ack is still coming; a wrong shell writes its parse error and then waits for the
 * end of input it will never get, which would hold the command until its timeout. The ack is still stripped when it
 * arrives late.
 */
const ACK_STDERR_GRACE_MS = 3000;

/**
 * Run one command on an open client.
 * Resolves { stdout, stderr, exitCode, durationMs, timedOut, truncated, aborted, connectionLost }.
 * Rejects only if the command provably never started: the channel could not be opened
 * (SSH_CHANNEL_OPEN_FAILED) or the server never answered the exec request (SSH_EXEC_NO_REPLY, with
 * `stdinPending` when the stdin the command needs was never sent). A connection lost after the
 * channel opened resolves with connectionLost: true and the output so far.
 *
 * Both timers start when exec() is called, not when the server replies: ssh2 calls back only after
 * the server answers the exec request, so a host that stalls that reply used to leave the call with
 * no deadline at all. When the command travels on stdin, Bosun also waits for the reply before it
 * sends the stdin the command needs, so a stalled reply leaves nothing running that could be
 * retried — only that case is retried, because it provably never ran.
 */
/**
 * @param {any} client
 * @param {string} command
 * @param {{ stdin?: string, windowsStdin?: boolean, windowsShell?: 'cmd' | 'powershell' | null, timeoutMs?: number, startTimeoutMs?: number, maxBytes?: number, pty?: object, onData?: (text: string, isErr: boolean) => void, signal?: AbortSignal, graceMs?: number }} [opts]
 *   `windowsStdin` is set by the Windows launcher path only: the whole script is written in one `write`, and the
 *   channel is ended only after the launcher answers with windows.SCRIPT_ACK (see windows.PS_STDIN_INNER), because
 *   a Windows SSH server can lose an end of input sent before the remote side read the data. `windowsShell` is the
 *   DefaultShell that command was written for, so stderr that names a wrong shell can end the input at once instead
 *   of waiting out the stderr grace. A pty must never be used with the launcher: the terminal echoes the script
 *   back, so the ack would not be the first line and the script would be refused with exit 97.
 */
function execRaw(client, command, opts = {}) {
  const {
    stdin, windowsStdin = false, windowsShell: launcherShell = null, timeoutMs = 30000, startTimeoutMs = EXEC_START_TIMEOUT_MS, maxBytes = 4 * 1024 * 1024,
    pty, onData, signal, graceMs = CLOSE_GRACE_MS,
  } = opts;
  const start = Date.now();
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let connectionLost = false;
    let opened = false;
    let stdinSent = false;
    /** @type {any} */
    let stream = null;
    let stdinEnded = false;
    /** A Windows script's stdout is held until its first line says whether it is the launcher's ack. */
    let ackWait = false;
    /** @type {Buffer[]} */
    let held = [];
    /** @type {any} */
    let ackTimer = null;
    /** @type {any} */
    let timer = null;
    /** @type {any} */
    let grace = null;
    /** @type {any} */
    let startTimer = null;
    let settled = false;

    /** End the channel once, and never after it was closed or the command settled (no write after end). */
    function endStdin() {
      clearAckTimer();
      if (stdinEnded) return;
      stdinEnded = true;
      if (settled || timedOut || aborted || !stream) return;
      if (stream.writableEnded === true || stream.destroyed === true) return;
      try { stream.end(); } catch { /* the channel is already gone */ }
    }
    /** Send the end of input if the launcher wrote to stderr and then stayed silent on stdout (see ACK_STDERR_GRACE_MS). */
    function armAckTimer() {
      if (ackTimer) return;
      ackTimer = setTimeout(() => { ackTimer = null; endStdin(); }, ACK_STDERR_GRACE_MS);
    }
    function clearAckTimer() {
      if (!ackTimer) return;
      clearTimeout(ackTimer);
      ackTimer = null;
    }
    /**
     * Does the stderr seen so far say the launcher itself failed? Only its own "did not arrive completely" line, or
     * the wrong-shell patterns a retry uses with nothing at all on stdout (isWrongShellResult). Progress a module
     * autoload writes as CLIXML matches neither, so it never ends the input early.
     */
    function stderrNamesLauncherFailure() {
      if (stderr.includes(windows.SCRIPT_INCOMPLETE_MESSAGE)) return true;
      return held.length === 0 && windows.isWrongShellStderr(launcherShell, stderr);
    }
    /** Hand a held first line to the caller unchanged (it turned out not to be the ack). */
    function releaseHeld() {
      clearAckTimer();
      if (!ackWait) return;
      ackWait = false;
      const all = Buffer.concat(held);
      held = [];
      if (all.length) deliver(all, false);
    }
    function settle(error, value) {
      if (settled) return;
      releaseHeld();
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(startTimer);
      clearAckTimer();
      timer = null;
      grace = null;
      startTimer = null;
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
      unwatch();
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(value);
    }
    function result() {
      releaseHeld();
      return {
        stdout, stderr, exitCode: timedOut ? 124 : -1, durationMs: Date.now() - start,
        timedOut, truncated, aborted, connectionLost,
      };
    }
    /**
     * Ask the remote side to stop (timeout or abort) and start the grace timer: if the server
     * never confirms the close, the command still settles, the same way a timeout does.
     */
    function closeChannel() {
      if (settled) return;
      releaseHeld();
      clearAckTimer();
      try { if (stream && stream.signal) stream.signal('KILL'); } catch { /* not supported everywhere */ }
      try { if (stream) stream.close(); } catch { /* ignore */ }
      // No channel to close (the server never answered): nothing to wait for.
      if (!stream) { settle(null, result()); return; }
      if (grace) return;
      grace = setTimeout(() => {
        grace = null;
        try { if (stream && stream.destroy) stream.destroy(); } catch { /* ignore */ }
        try { if (stream && stream.signal) stream.signal('KILL'); } catch { /* ignore */ }
        settle(null, result());
      }, graceMs);
    }
    function onAbort() {
      aborted = true;
      closeChannel();
    }
    const unwatch = watchConnection(client, (err) => {
      if (!opened) {
        // Nothing ran yet, so this is as retryable as a channel that would not open.
        return settle(setOpenFailed(err));
      }
      // The command did run (and may have taken effect): report it, never let a caller retry it.
      connectionLost = true;
      settle(null, result());
    });
    const cb = (err, s) => {
      clearTimeout(startTimer);
      startTimer = null;
      // Settled while the reply was in flight (timeout or start watchdog): close what just arrived.
      if (settled) {
        try { if (s) { if (s.signal) s.signal('KILL'); s.close(); } } catch { /* ignore */ }
        return;
      }
      if (err) return settle(setOpenFailed(err));
      opened = true;
      stream = s;
      stream.on('data', d => take(d, false));
      stream.stderr.on('data', d => take(d, true));
      stream.on('close', (code) => {
        if (timedOut) return settle(null, result());
        settle(null, { ...result(), exitCode: typeof code === 'number' ? code : -1 });
      });
      if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
      if (timedOut || aborted) closeChannel();
      if (stdin !== undefined) {
        stdinSent = true;
        if (windowsStdin) {
          // One write and no end yet: the launcher reads the whole script up to its end marker, answers with
          // SCRIPT_ACK, and only then is the end of input sent (a Windows SSH server can lose an early EOF).
          ackWait = true;
          try { stream.write(stdin); } catch { /* the channel is already gone */ }
        } else {
          stream.end(stdin);
        }
      } else {
        stream.end();
      }
    };
    function take(chunk, toErr) {
      if (settled) return;
      if (toErr) {
        deliver(chunk, true);
        // stderr does not end the ack wait: a launcher can write CLIXML progress before its ack, and the ack still
        // arrives afterwards. Only a failure the launcher itself cannot recover from ends the input now; any other
        // stderr arms one short timer, so a wrong shell does not hold the command to its timeout.
        if (ackWait) {
          if (stderrNamesLauncherFailure()) { clearAckTimer(); endStdin(); } else armAckTimer();
        }
        return;
      }
      if (ackWait) return holdFirstLine(chunk);
      deliver(chunk, false);
    }
    /**
     * Hold the stdout of a Windows script until its first line is complete. An ack line is the launcher saying it has
     * read the whole script: strip it, send the end of input and pass on whatever follows. Anything else is not our
     * launcher (a wrong shell, an early failure): pass it through unchanged and end, so the caller sees it at once.
     */
    function holdFirstLine(chunk) {
      held.push(chunk);
      const all = Buffer.concat(held);
      const nl = all.indexOf(0x0a);
      if (nl < 0) {
        // The ack may arrive in several chunks, and its CR before the LF may already be here.
        if (windows.SCRIPT_ACK.startsWith(all.toString('utf8').replace(/\r$/, ''))) return;
        held = [];
        ackWait = false;
        deliver(all, false);
        return endStdin();
      }
      const line = all.subarray(0, nl).toString('utf8').replace(/\r$/, '');
      const rest = all.subarray(nl + 1);
      held = [];
      ackWait = false;
      clearAckTimer();
      if (line === windows.SCRIPT_ACK) {
        endStdin();
        if (rest.length) deliver(rest, false);
      } else {
        // Not our launcher (a wrong shell, an early failure): pass it all through unchanged, then end.
        deliver(all, false);
        endStdin();
      }
    }
    function deliver(chunk, toErr) {
      // onData always sees the chunk: long jobs (upgrades, pulls) stream through it and may print more
      // than maxBytes. Only the buffered stdout/stderr is capped, and the command keeps running.
      if (onData) { try { onData(chunk.toString('utf8'), toErr); } catch { /* a faulty listener must not break the command */ } }
      if (truncated) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        truncated = true;
        return;
      }
      if (toErr) stderr += chunk.toString('utf8'); else stdout += chunk.toString('utf8');
    }

    // Both deadlines run from here, whatever the server does with the request.
    timer = setTimeout(() => { timedOut = true; closeChannel(); }, timeoutMs);
    if (startTimeoutMs > 0) {
      startTimer = setTimeout(() => {
        startTimer = null;
        if (settled || opened) return;
        const err = new Error(`the host accepted the command but never started it (no reply to the exec request within ${startTimeoutMs} ms); a network filter driver or security software on the host may be interfering`);
        err.code = NO_REPLY;
        // A script sent on stdin cannot have run: the launcher executes only what it reads from stdin.
        err.stdinPending = stdin !== undefined && !stdinSent;
        settle(err);
      }, startTimeoutMs);
    }
    try {
      if (pty) client.exec(command, { pty }, cb); else client.exec(command, cb);
    } catch (err) {
      settle(setOpenFailed(err));
    }
  });
}

/** True when the command provably never ran, so running it again cannot duplicate its effect. */
/** Per connection: the Windows DefaultShell the host runs commands with (see windows.SHELL_PROBE). */
const windowsShellOf = new WeakMap();

function windowsShell(client) {
  let p = windowsShellOf.get(client);
  if (!p) {
    // A failed or unclear probe keeps the cmd.exe form (the OpenSSH default) and is asked again next time.
    p = execRaw(client, windows.SHELL_PROBE, { timeoutMs: 15000 })
      .then((r) => windows.parseShellProbe(r.stdout), () => null)
      .then((shell) => { if (!shell) windowsShellOf.delete(client); return shell; });
    windowsShellOf.set(client, p);
  }
  return p;
}

/**
 * The Windows script launcher, adapted to the host's DefaultShell (asked once per connection). When the shell has
 * changed since it was asked, the launcher fails before running anything (windows.isWrongShellResult): the shell is
 * asked again and the script sent once more in the right form.
 */
async function execWindowsLauncher(client, opts) {
  const shell = await windowsShell(client);
  // A Windows script needs its end of input held back until the launcher has read it (windows.PS_STDIN_INNER).
  const script = { ...opts, windowsStdin: true, windowsShell: shell };
  const first = await execRaw(client, windows.commandForShell(windows.PS_STDIN_COMMAND, shell), script);
  if (!windows.isWrongShellResult(shell, first)) return first;
  windowsShellOf.delete(client);
  // The failure itself says which shell it was not; a probe that cannot answer falls back to that.
  const next = (await windowsShell(client)) || (shell === 'powershell' ? 'cmd' : 'powershell');
  if (next === (shell || 'cmd')) return first;
  windowsShellOf.set(client, Promise.resolve(next));
  return execRaw(client, windows.commandForShell(windows.PS_STDIN_COMMAND, next), script);
}

/**
 * Run one command on a connected client. The Windows script launcher (windows.execScript) is first adapted to the
 * host's DefaultShell; every other command runs as given.
 * @param {any} client
 * @param {string} command
 * @param {Parameters<typeof execRaw>[2]} [opts]
 * @returns {ReturnType<typeof execRaw>}
 */
function exec(client, command, opts = {}) {
  if (command !== windows.PS_STDIN_COMMAND) return execRaw(client, command, opts);
  return execWindowsLauncher(client, opts);
}

function isRetryableExecError(err, opts = {}) {
  const code = err && err.code;
  if (code === CHANNEL_OPEN_FAILED) return true;
  // A no-reply stall is per connection (sshd suspends that channel) and only safe when the stdin the
  // command needed was never sent. Without stdin a Linux command may already be running.
  return code === NO_REPLY && err.stdinPending === true && opts.stdin !== undefined;
}

/**
 * exec() with one retry on a FRESH connection when the command provably never started (see
 * isRetryableExecError). `reconnect()` must end the stuck client and return a new one.
 */
async function execRetrying(client, command, opts = {}, reconnect) {
  try {
    return await exec(client, command, opts);
  } catch (err) {
    if (!isRetryableExecError(err, opts) || typeof reconnect !== 'function') throw err;
    const fresh = await reconnect(err);
    try {
      return await exec(fresh, command, opts);
    } catch (again) {
      // The stall can be host-wide (a filter driver), so a fresh connection is no guarantee: say so.
      if (again && again.code === NO_REPLY) again.message += ' (retried once on a new connection)';
      throw again;
    }
  }
}

/** Tag an error as "the command never started" so a caller may safely retry it. */
function setOpenFailed(err) {
  const e = err instanceof Error ? err : new Error(String(err));
  e.code = CHANNEL_OPEN_FAILED;
  return e;
}

/**
 * Call `fn(error)` when the connection itself goes away while a command is running. One pair of
 * listeners per client, however many channels are open on it, so a client with many parallel
 * commands does not trip the EventEmitter listener limit.
 */
const CONN_WATCHERS = Symbol.for('bosun.ssh.connWatchers');

function watchConnection(client, fn) {
  /** @type {any} */
  let w = client[CONN_WATCHERS];
  if (!w) {
    w = { fns: new Set(), onClose: null, onError: null };
    w.onClose = () => { for (const f of Array.from(w.fns)) { try { f(new Error('SSH connection closed while the command was running')); } catch { /* ignore */ } } };
    w.onError = (err) => { for (const f of Array.from(w.fns)) { try { f(err instanceof Error ? err : new Error(String(err))); } catch { /* ignore */ } } };
    try { client.on('close', w.onClose); } catch { /* ignore */ }
    try { client.on('error', w.onError); } catch { /* ignore */ }
    client[CONN_WATCHERS] = w;
  }
  w.fns.add(fn);
  return () => { w.fns.delete(fn); };
}

/**
 * Start a long-running command and stream its stdout line by line.
 * Returns { done: Promise<{ exitCode, stderr, cancelled }>, cancel() }. Cancelling closes
 * the channel; the remote process gets SIGPIPE/EOF and exits. Like exec(), a close the
 * server never confirms settles after a grace period instead of hanging forever.
 */
function streamLines(client, command, onLine, { timeoutMs = 6 * 3600 * 1000, startTimeoutMs = EXEC_START_TIMEOUT_MS, graceMs = CLOSE_GRACE_MS } = {}) {
  let channel = null;
  let cancelled = false;
  let closing = false;
  let settled = false;
  let closeChannel = () => {};
  const done = new Promise((resolve, reject) => {
    let buf = '';
    let stderr = '';
    /** @type {any} */
    let timer = null;
    /** @type {any} */
    let grace = null;
    /** @type {any} */
    let startTimer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(startTimer);
      timer = null;
      grace = null;
      startTimer = null;
      unwatch();
      if (error) reject(error instanceof Error ? error : new Error(String(error)));
      else {
        if (buf.trim()) { try { onLine(buf.trim()); } catch { /* ignore */ } }
        buf = '';
        resolve(value);
      }
    };
    const flushResult = () => ({ exitCode: -1, stderr, cancelled });
    closeChannel = () => {
      if (settled || closing) return;
      closing = true;
      try { if (channel && channel.signal) channel.signal('KILL'); } catch { /* ignore */ }
      try { if (channel) channel.close(); } catch { /* ignore */ }
      // No channel to close (the server never answered): nothing to wait for.
      if (!channel) { finish(null, flushResult()); return; }
      grace = setTimeout(() => {
        grace = null;
        try { if (channel && channel.destroy) channel.destroy(); } catch { /* ignore */ }
        try { if (channel && channel.signal) channel.signal('KILL'); } catch { /* ignore */ }
        finish(null, flushResult());
      }, graceMs);
    };

    const unwatch = watchConnection(client, (err) => finish(err));

    // Both deadlines run from here: the reply may never come (see exec()).
    timer = setTimeout(() => { closeChannel(); }, timeoutMs);
    if (startTimeoutMs > 0) {
      startTimer = setTimeout(() => {
        startTimer = null;
        if (settled || channel) return;
        const err = new Error(`the host accepted the command but never started it (no reply to the exec request within ${startTimeoutMs} ms); a network filter driver or security software on the host may be interfering`);
        err.code = NO_REPLY;
        err.stdinPending = false;
        finish(err);
      }, startTimeoutMs);
    }
    try {
      client.exec(command, (err, stream) => {
        clearTimeout(startTimer);
        startTimer = null;
        if (settled) {
          try { if (stream) { if (stream.signal) stream.signal('KILL'); stream.close(); } } catch { /* ignore */ }
          return;
        }
        if (err) return finish(err);
        channel = stream;
        stream.on('data', d => {
          buf += d.toString('utf8');
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).replace(/\r$/, '');
            buf = buf.slice(i + 1);
            if (line) { try { onLine(line); } catch { /* consumer errors must not kill the stream */ } }
          }
        });
        stream.stderr.on('data', d => { if (stderr.length < 8192) stderr += d.toString('utf8'); });
        stream.on('close', code => {
          finish(null, { exitCode: typeof code === 'number' ? code : -1, stderr, cancelled });
        });
        if (cancelled) {
          // cancel() ran before the channel existed: close it now, the grace timer is already armed.
          if (closing) { try { stream.close(); } catch { /* ignore */ } } else closeChannel();
          return;
        }
        stream.end();
      });
    } catch (err) {
      finish(err);
    }
  });
  return {
    done,
    cancel() {
      cancelled = true;
      closeChannel();
    },
  };
}

/** Quote a string for a POSIX shell. */
function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

module.exports = {
  connect, exec, execRetrying, isRetryableExecError, streamLines, fingerprint, decryptSecret, shQuote, HostKeyMismatchError,
  SSH_CHANNEL_OPEN_FAILED: CHANNEL_OPEN_FAILED, SSH_EXEC_NO_REPLY: NO_REPLY,
};
