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
 *  - the newest picture is always written; a kept picture is written at most once per `keepEverySec`;
 *  - history stops when the disk is nearly full, and the reason is kept for whoever asks;
 *  - clean-up (age and size, oldest first) runs at start and at least hourly, and folders of cameras that no longer
 *    exist are removed.
 *
 * Plain CommonJS: the poller runs it.
 */

const { cameraKey } = require('./settings');

const RETRY_BASE_MS = 5 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;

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
    /** @type {Map<string, CameraTarget>} */
    this.wanted = new Map();
    this.lastCleanup = 0;
    /** Keys whose folder was already swept while they were not wanted. */
    this.sweptAt = 0;
  }

  /**
   * Say which cameras should be recording now (from the database, once per poller cycle). A camera that disappears from
   * this list is stopped: its widget, server or setting went away.
   * @param {CameraTarget[]} targets
   */
  setTargets(targets) {
    /** @type {Map<string, CameraTarget>} */
    const next = new Map();
    for (const target of targets || []) {
      if (!target || !target.record) continue;
      next.set(cameraKey(target), target);
    }
    this.wanted = next;
  }

  /** Every camera the recorder knows about, recording or not (the routes report the reason history stopped). */
  cameraKeys() {
    return Array.from(this.wanted.keys());
  }

  /** Start, stop and clean as the wanted list and the clock say. Called every second by the poller. */
  async tick() {
    const now = this.now();
    // Stop what is no longer wanted.
    for (const [key, entry] of Array.from(this.running)) {
      if (this.wanted.has(key)) continue;
      this.stop(key, 'the camera is no longer recording');
      void entry;
    }
    // Start what is wanted and due.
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
      state.starting = true;
      await this.start(key, target, state);
    }
    if (now - this.lastCleanup >= CLEANUP_EVERY_MS || this.lastCleanup === 0) {
      this.lastCleanup = now;
      this.cleanup(now);
    }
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
    let handle;
    try {
      handle = await this.open(target, key, {
        frame: (frame, at) => this.handleFrame(key, target, frame, at),
        end: (err) => this.handleEnd(key, err),
      });
    } catch (err) {
      state.starting = false;
      this.failed(key, err);
      return;
    }
    state.starting = false;
    // The stream may have ended while it was being opened (a widget deleted in between).
    if (!this.wanted.has(key) || this.wanted.get(key) !== target) {
      try { handle.stop(); } catch { /* already gone */ }
      return;
    }
    this.running.set(key, {
      handle, target, scriptId: target.scriptId, settings: { ...target.settings },
      nextKeepAt: 0, startedAt: this.now(),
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

  /** Write a picture: always the newest, and one for the history at most every `keepEverySec`. */
  handleFrame(key, target, frame, at = this.now()) {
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
    if (entry.nextKeepAt && at < entry.nextKeepAt) return;
    const problem = this.store.historyProblem();
    state.historyProblem = problem;
    if (problem) return;
    try {
      this.store.writeHistory(key, frame, at);
      entry.nextKeepAt = at + target.settings.keepEverySec * 1000;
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

  /** Clean every known camera up (age and size) and remove the folders of cameras that no longer exist. */
  cleanup(now = this.now()) {
    const keep = [];
    for (const [key, target] of this.wanted) {
      keep.push(key);
      try {
        this.store.cleanup(key, { keepDays: target.settings.keepDays, maxMb: target.settings.maxMb, now });
      } catch (err) {
        this.warn(`${key}: clean-up failed: ${messageOf(err)}`);
      }
      this.stateOf(key).historyProblem = this.store.historyProblem();
    }
    // A camera whose widget or server is gone leaves its folder behind: remove it, so a deleted widget costs no space.
    try { this.store.sweep(keep); } catch (err) { this.warn(`removing old camera folders failed: ${messageOf(err)}`); }
  }

  /** What the routes, the MCP tool and the health endpoint report. */
  status() {
    const out = [];
    for (const [key, target] of this.wanted) {
      const entry = this.running.get(key);
      const state = this.stateOf(key);
      out.push({
        key, serverId: target.serverId, widgetType: target.widgetType,
        recording: !!entry, everySec: target.settings.everySec, keepEverySec: target.settings.keepEverySec,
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
  }
}

module.exports = {
  CameraRecorder, RETRY_BASE_MS, RETRY_MAX_MS, CLEANUP_EVERY_MS, messageOf,
};
