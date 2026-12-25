'use strict';

/**
 * Write a channel's stdin in small pieces, with a pause between them.
 *
 * A Windows OpenSSH server sometimes never delivers an exec channel's stdin when the whole script arrives as one
 * large write while other commands run on the same connection. Measured live (Windows Server 2025, Win32-OpenSSH,
 * ssh2, 4 commands at once on one connection, 48 runs each):
 *   7 KB in one write: 9 hung;  20 KB in one write: 9;  3 KB in one write: 0;
 *   7 KB in 1 KB pieces without a pause: 5;  7 KB / 3 KB / 20 KB in 1 KB pieces 10 ms apart: 0.
 * It is the server, not PowerShell (`findstr` as the remote program hangs too). Small pieces and a pause are both
 * needed, so a script goes out in pieces of at most 2048 bytes, 10 ms apart (the collector's own script is 5.5 KB).
 * Data that fits in one piece is written exactly as before, in a single `end(data)`.
 */

const PIECE_BYTES = 2048;
const PIECE_PAUSE_MS = 10;

/**
 * @param {any} channel a writable channel (an ssh2 ClientChannel)
 * @param {string|Buffer} data
 * @param {{ end?: boolean, onFirstWrite?: () => void, pieceBytes?: number, pauseMs?: number }} [opts]
 *   `end` (default true) ends the channel after the last piece; `onFirstWrite` runs when the first piece is written.
 * @returns {{ done: Promise<boolean>, cancel: () => void }} `done` resolves true when every piece was written (and the
 *   channel ended), false when the write was stopped first; it never rejects. `cancel()` writes nothing more, clears
 *   the pending timer and the drain listener, and is safe to call at any time.
 */
function writeInPieces(channel, data, opts = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const pieceBytes = opts.pieceBytes || PIECE_BYTES;
  const pauseMs = opts.pauseMs === undefined ? PIECE_PAUSE_MS : opts.pauseMs;
  const endAfter = opts.end !== false;
  let offset = 0;
  /** @type {any} */
  let timer = null;
  let settled = false;
  let paced = false;
  /** @type {(written: boolean) => void} */
  let resolveDone = () => {};
  const done = new Promise((resolve) => { resolveDone = resolve; });

  function settle(written) {
    if (settled) return;
    settled = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (paced) {
      channel.removeListener('drain', step);
      channel.removeListener('error', stop);
      channel.removeListener('close', stop);
    }
    resolveDone(written);
  }

  function stop() { settle(false); }

  function first() {
    if (opts.onFirstWrite) { try { opts.onFirstWrite(); } catch { /* ignore */ } }
  }

  function end() {
    try { channel.end(); } catch { /* the channel is already gone */ }
  }

  function step() {
    timer = null;
    if (settled) return;
    if (channel.writableEnded === true || channel.destroyed === true) return stop();
    if (offset >= buf.length) {
      if (endAfter) end();
      return settle(true);
    }
    const piece = buf.subarray(offset, Math.min(offset + pieceBytes, buf.length));
    if (offset === 0) first();
    offset += piece.length;
    let accepted = true;
    try { accepted = channel.write(piece) !== false; } catch { return stop(); }
    if (!accepted) return; // 'drain' resumes the writes
    if (offset >= buf.length) {
      if (endAfter) end();
      return settle(true);
    }
    timer = setTimeout(step, pauseMs);
  }

  if (!buf.length) {
    if (endAfter) end();
    settle(true);
    return { done, cancel: stop };
  }
  if (buf.length <= pieceBytes) {
    first();
    let written = true;
    try {
      if (endAfter) channel.end(data); else channel.write(buf);
    } catch {
      written = false;
    }
    settle(written);
    return { done, cancel: stop };
  }

  paced = true;
  channel.on('drain', step);
  channel.on('error', stop);
  channel.on('close', stop);
  step();
  return { done, cancel: stop };
}

module.exports = { writeInPieces, PIECE_BYTES, PIECE_PAUSE_MS };
