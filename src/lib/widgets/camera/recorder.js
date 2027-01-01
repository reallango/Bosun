'use strict';

/**
 * Recording pictures from widget cameras (level 36). One recorder per camera on one node, and only on the cluster
 * leader (like the poller): it opens ONE long-running package script per camera, writes the newest picture and every
 * `keepEverySec` one to the store, and stops when there is nothing to record.
 *
 * The recorder is pure bookkeeping around three injected pieces (store, open and clock), so every rule below is
 * testable without a host:
 *
 *  - it runs while `record.when` holds for a widget of that camera, and stops when it stops holding, when the widget or
 *    its setting goes away, or when the host cannot be reached (the stream ends);
 *  - after a failure it retries with a growing pause (5 s, 10 s, 20 s ... at most 5 minutes);
 *  - the newest picture is always written; a kept picture is written at most once per `keepEverySec`, at the rate the
 *    camera has NOW (a changed setting takes effect without restarting the host process);
 *  - history stops when the disk is nearly full, and the reason is kept for whoever asks;
 *  - clean-up (age and size, oldest first) runs at start and at least hourly for EVERY configured camera, recording or
 *    not, so a camera that is switched off or idle ages out instead of being deleted;
 *  - the folder of a camera that is gone from a successfully read list is removed only once nothing has been written to
 *    it for a day, so neither a restart nor an unreadable database can cost anyone their pictures.
 *
 * Plain CommonJS: the poller runs it.
 */

const { cameraKey } = require('./settings');

const RETRY_BASE_MS = 5 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;
/** A folder whose camera is no longer configured is only removed once nothing was written to it for this long. */
const UNTOUCHED_REMOVE_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {object} CameraTarget
 * @property {string} serverId
 * @property {string} widgetType
 * @property {Record<string, unknown>} args     the script's arguments, resolved from the widget's settings
 * @property {string} scriptId
 * @property {string} as                        the account the script runs as
 * @property {{ everySec: number, keepEverySec: number, keepDays: number, maxMb: number }} settings
 * @property {boolean} record                   whether recording should run now (`record.when` holds)
 */

/** An error a stream reports: a message Bosun may show, and whether retrying can help. */
function messageOf(err) {
  if (!err) return 'the camera stream ended';
  const text = typeof err === 'string' ? err : (err.message || String(err));
  // eslint-disable-next-line no-control-regex
  const clean = String(text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.slice(0, 300) || 'the camera stream ended';
}

class CameraRecorder {
  /**
   * @param {{
   *   store: import('./store').PictureStore,
   *   open: (target: CameraTarget, key: string, handlers: { frame: (frame: any, at: number) => void, end: (err?: any) => void }) => Promise<{ stop: () => void }>,
   *   now?: () => number,
   *   warn?: (...args: any[]) => void,
   * }} opts
   */
  constructor(opts) {
    this.store = opts.store;
    this.open = opts.open;
    this.now = opts.now || (() => Date.now());
    this.warn = opts.warn || (() => {});
    /** @type {Map<string, any>} */
    this.running = new Map();
    /** The cameras that should be recording now, one entry per camera: @type {Map<string, CameraTarget>} */
    this.wanted = new Map();
    /**
     * Every configured camera, recording or not (`{ target, keepDays, maxMb }`), so history ages out for a camera that is
     * idle or switched off instead of being deleted with its folder.
     * @type {Map<string, { target: CameraTarget, keepDays: number, maxMb: number }>}
     */
    this.known = new Map();
    this.lastCleanup = 0;
  }

  /**
   * Say which cameras exist and which of them should be recording now (from the database, once per poller cycle). Only
   * ever called with a list that was read successfully: a failed read leaves this recorder exactly as it was.
   *
   * Every configured camera is remembered, recording or not, because its history must age out on its own terms. A camera
   * that disappears from the list stops, and its folder is left alone for a day (see `cleanup`).
   * @param {CameraTarget[]} targets
   */
  setTargets(targets) {
    /** @type {Map<string, CameraTarget>} */
    const wanted = new Map();
    /** @type {Map<string, { target: CameraTarget, keepDays: number, maxMb: number }>} */
    const known = new Map();
    for (const target of targets || []) {
      if (!target) continue;
      const key = cameraKey(target);
      const entry = known.get(key);
      if (!entry) {
        known.set(key, { target, keepDays: target.settings.keepDays, maxMb: target.settings.maxMb });
      } else {
        // Two instances of one camera may keep different amounts: never delete more than one of them would.
        entry.keepDays = Math.max(entry.keepDays, target.settings.keepDays);
        entry.maxMb = Math.max(entry.maxMb, target.settings.maxMb);
        if (target.record && !entry.target.record) entry.target = target;
      }
      if (target.record && !wanted.has(key)) wanted.set(key, target);
    }
    this.wanted = wanted;
    this.known = known;
  }

  /** Every camera the recorder knows about, recording or not (the routes report the reason history stopped). */
  cameraKeys() {
    return Array.from(this.known.keys());
  }

  /** Start, stop and clean as the wanted list and the clock say. Called every second by the poller. */
  async tick() {
    const now = this.now();
    // Stop what is no longer wanted.
    for (const key of Array.from(this.running.keys())) {
      if (this.wanted.has(key)) continue;
      this.stop(key, 'the camera is no longer recording');
    }
    // Start what is wanted and due. Each camera is opened independently: one unreachable host must not hold up the rest.
    const starting = [];
    for (const [key, target] of this.wanted) {
      const entry = this.running.get(key);
      if (entry) {
        // A changed interval or script restarts the stream, so the camera's settings take effect.
        if (entry.settings.everySec !== target.settings.everySec || entry.scriptId !== target.scriptId) this.stop(key, 'the settings changed');
        else continue;
      }
      const state = this.stateOf(key);
      if (state.starting) continue;
      if (state.nextTryAt && now < state.nextTryAt) continue;
      starting.push(this.start(key, target, state));
    }
    if (now - this.lastCleanup >= CLEANUP_EVERY_MS || this.lastCleanup === 0) {
      this.lastCleanup = now;
      this.cleanup(now);
    }
    if (starting.length) await Promise.all(starting);
  }

  /** Per-key bookkeeping that outlives one stream (the failure count and the next allowed try). */
  stateOf(key) {
    let entry = this.states && this.states.get(key);
    if (!entry) {
      if (!this.states) this.states = new Map();
      entry = { starting: false, failures: 0, nextTryAt: 0, lastError: null, historyProblem: null, newestAt: null, keptCount: 0 };
      this.states.set(key, entry);
    }
    return entry;
  }

  async start(key, target, state) {
    state.starting = true;
    // A stream can end while it is still being opened: remembering that stops a dead handle from being stored, which
    // would leave the camera recording nothing for ever.
    let ended = false;
    let handle;
    try {
      handle = await this.open(target, key, {
        frame: (frame, at) => this.handleFrame(key, frame, at),
        end: (err) => { ended = true; this.handleEnd(key, err); },
      });
    } catch (err) {
      state.starting = false;
      this.failed(key, err);
      return;
    }
    state.starting = false;
    // The stream may have ended while it was being opened, or its camera may be gone (a widget deleted in between).
    // The list is read again every poller cycle, so the target object may be a new one for the very same camera.
    if (ended || !this.wanted.has(key)) {
      try { handle.stop(); } catch { /* already gone */ }
      return;
    }
    this.running.set(key, {
      handle, target, scriptId: target.scriptId, settings: { ...target.settings },
      lastKeptAt: 0, startedAt: this.now(),
    });
  }

  /** Stop one camera's stream without touching its history (the recorder keeps what it already stored). */
  stop(key, reason) {
    const entry = this.running.get(key);
    this.running.delete(key);
    if (!entry) return;
    try { entry.handle.stop(); } catch { /* already gone */ }
    if (reason) this.warn(`${key}: ${reason}`);
  }

  /**
   * The camera as it is configured NOW: a changed `keepEverySec`, `keepDays` or `maxMb` takes effect on the next frame
   * instead of waiting for the stream to restart.
   */
  currentTarget(key) {
    return this.wanted.get(key) || (this.known.get(key) ? this.known.get(key).target : null);
  }

  /** Write a picture: always the newest, and one for the history at most every `keepEverySec`. */
  handleFrame(key, frame, at = this.now()) {
    const target = this.currentTarget(key);
    if (!target) return;
    const entry = this.running.get(key);
    const state = this.stateOf(key);
    try {
      this.store.writeLatest(key, frame, at);
      state.newestAt = at;
      state.lastError = null;
      state.failures = 0;
      state.nextTryAt = 0;
    } catch (err) {
      // Nothing to keep and nothing to show from this frame; the stream stays up.
      this.warn(`${key}: the newest picture could not be written: ${messageOf(err)}`);
      return;
    }
    if (!entry) return;
    // The interval counts from the last kept picture and is read from the settings as they are now, so a new
    // `keepEverySec` takes effect without restarting the host process.
    if (entry.lastKeptAt && at - entry.lastKeptAt < target.settings.keepEverySec * 1000) return;
    const problem = this.store.historyProblem();
    state.historyProblem = problem;
    if (problem) return;
    try {
      this.store.writeHistory(key, frame, at);
      entry.lastKeptAt = at;
      state.keptCount += 1;
    } catch (err) {
      this.warn(`${key}: a kept picture could not be written: ${messageOf(err)}`);
    }
  }

  /** The stream ended (a host error, a lost connection, a script that died): retry with a growing pause. */
  handleEnd(key, err) {
    const entry = this.running.get(key);
    if (entry) {
      this.running.delete(key);
      try { entry.handle.stop(); } catch { /* already gone */ }
    }
    this.failed(key, err, !entry);
  }

  failed(key, err, silent = false) {
    const state = this.stateOf(key);
    state.failures += 1;
    const pause = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(state.failures - 1, 6));
    state.nextTryAt = this.now() + pause;
    state.lastError = messageOf(err);
    if (!silent) this.warn(`${key}: ${state.lastError}; retrying in ${Math.round(pause / 1000)} s`);
  }

  /**
   * Clean every configured camera up (age and size), recording or not, so an idle or a switched-off camera ages out
   * instead of losing its folder. Then remove the folders of cameras that are gone from the list — but only ones nothing
   * was written to for a day, because a list that was read badly, or a Bosun that just restarted, must never cost
   * anybody their pictures.
   */
  cleanup(now = this.now()) {
    const keep = [];
    for (const [key, entry] of this.known) {
      keep.push(key);
      try {
        this.store.cleanup(key, { keepDays: entry.keepDays, maxMb: entry.maxMb, now });
      } catch (err) {
        this.warn(`${key}: clean-up failed: ${messageOf(err)}`);
      }
      this.stateOf(key).historyProblem = this.store.historyProblem();
    }
    try {
      this.store.sweep(keep, { now, minAgeMs: UNTOUCHED_REMOVE_MS });
    } catch (err) {
      this.warn(`removing old camera folders failed: ${messageOf(err)}`);
    }
  }

  /** What the routes, the MCP tool and the health endpoint report (every configured camera, recording or not). */
  status() {
    const out = [];
    for (const [key, entry] of this.known) {
      const target = entry.target;
      const state = this.stateOf(key);
      out.push({
        key, serverId: target.serverId, widgetType: target.widgetType,
        recording: this.running.has(key), everySec: target.settings.everySec, keepEverySec: target.settings.keepEverySec,
        newestAt: state.newestAt, keptCount: state.keptCount, lastError: state.lastError,
        historyProblem: state.historyProblem,
      });
    }
    return out;
  }

  /** Stop every stream (shutdown, or this node is no longer the leader). */
  stopAll(reason) {
    for (const key of Array.from(this.running.keys())) this.stop(key, reason);
    this.wanted = new Map();
    this.known = new Map();
  }
}

module.exports = {
  CameraRecorder, RETRY_BASE_MS, RETRY_MAX_MS, CLEANUP_EVERY_MS, messageOf,
};
