'use strict';

/**
 * Reading a widget's camera declaration (level 36): when it applies, the arguments its script gets, and the recording
 * settings, with every number clamped. Plain CommonJS so the poller can use it; pure, no database and no host.
 *
 *   "camera": {
 *     "script": "camera_frames",
 *     "args": { "url": "config.base_url" },
 *     "permission": "x.camera",
 *     "when": { "field": "config.camera", "equals": true },
 *     "record": {
 *       "when": { "field": "data.flags.busy", "equals": 1 },
 *       "everySec": "config.camera_every_sec", "keepEverySec": "config.camera_keep_every_sec",
 *       "keepDays": "config.camera_keep_days", "maxMb": "config.camera_max_mb"
 *     },
 *     "status": "summary"
 *   }
 *
 * A number is either a literal or a `config.`/`data.` path into what Bosun already holds for the widget. A value that is
 * missing, not a number or out of range is clamped (or replaced by the default), never passed on: a package cannot make
 * Bosun take a picture every 10 ms or keep 30 years of them.
 */

const { evalCond, getPath } = require('../runtime/cond');
const { configValue } = require('../../collect/package-state');

/** everySec 2-300 (default 5), keepEverySec 10-3600 (default 60), keepDays 1-90 (default 7), maxMb 10-5000 (default 500). */
const LIMITS = {
  everySec: { min: 2, max: 300, def: 5 },
  keepEverySec: { min: 10, max: 3600, def: 60 },
  keepDays: { min: 1, max: 90, def: 7 },
  maxMb: { min: 10, max: 5000, def: 500 },
};

/** The interval the live view asks the stream for: at most two frames a second. */
const LIVE_INTERVAL_MS = 500;
/** The most a viewer's connection stays open before the page reconnects (15 minutes). */
const LIVE_MAX_CONNECTION_MS = 15 * 60 * 1000;
/** How long the host process lives after the last viewer left. */
const LIVE_IDLE_STOP_MS = 10 * 1000;
/** Viewers of one camera on one node. */
const LIVE_MAX_VIEWERS = 8;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * One declared number: a literal, a numeric string, or a path into `ctx` (`config.` reads the widget's settings,
 * `data.` its stored data). Returns null when there is nothing usable there.
 * @param {unknown} raw
 * @param {Record<string, unknown>} ctx
 * @returns {number | null}
 */
function declaredNumber(raw, ctx) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string' || !raw) return null;
  if (raw.startsWith('config.')) {
    const value = configValue(ctx.config, raw);
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (raw.startsWith('data.')) {
    const value = getPath(ctx.data, raw.slice(5));
    const n = Number(value);
    return value === undefined || value === null || value === '' || !Number.isFinite(n) ? null : n;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Clamp one of the four recording numbers (whole numbers only). */
function clamped(name, raw, ctx) {
  const limit = LIMITS[name];
  const n = declaredNumber(raw, ctx);
  if (n === null) return limit.def;
  return Math.min(limit.max, Math.max(limit.min, Math.round(n)));
}

/** Does this camera apply to the widget instance (`when` reads its settings and the server)? No `when` means yes. */
function cameraApplies(camera, config, server) {
  if (!isObj(camera)) return false;
  if (typeof camera.script !== 'string' || !camera.script) return false;
  if (!camera.when) return true;
  return evalCond(camera.when, { config: config || {}, server: server || {} });
}

/** Should a picture be recorded right now? `record.when` reads the widget's stored `data` and its `config`. No `when` means yes. */
function recordApplies(record, ctx) {
  if (!isObj(record)) return true;
  if (!record.when) return true;
  return evalCond(record.when, { data: ctx.data === undefined ? null : ctx.data, config: ctx.config || {} });
}

/**
 * The recording settings of one widget instance, clamped: `{ everySec, keepEverySec, keepDays, maxMb }`.
 * @param {unknown} record the camera's `record` object (missing: the defaults)
 * @param {{ data?: unknown, config?: Record<string, unknown> }} ctx
 */
function recordSettings(record, ctx = {}) {
  const r = isObj(record) ? record : {};
  const out = {};
  for (const name of Object.keys(LIMITS)) out[name] = clamped(name, r[name], ctx);
  return out;
}

/**
 * The arguments the camera script runs with: only the widget's own stored settings and the script's declared defaults,
 * never anything a caller sent (`resolveArgs` in collect/package-state.js is the same rule as a dataset's args).
 * @param {Record<string, string>} argMap `args` of the camera: parameter -> `config.<path>`
 * @param {Record<string, any>} params the script's declared parameters
 * @param {Record<string, unknown>} config the widget instance's settings
 */
function cameraArgs(argMap, params, config) {
  /** @type {Record<string, unknown>} */
  const values = {};
  for (const [name, path] of Object.entries(isObj(argMap) ? argMap : {})) {
    const declared = params && params[name];
    const v = configValue(config, path);
    const dflt = declared ? declared.default : undefined;
    values[name] = v === undefined || v === null || v === '' ? dflt : v;
  }
  // Parameters the camera does not map keep their own default (a script may declare one it does not need from settings).
  for (const [name, declared] of Object.entries(params || {})) {
    if (values[name] !== undefined) continue;
    if (declared && declared.default !== undefined) values[name] = declared.default;
  }
  return values;
}

/**
 * The identity of one camera on one node: the server, the widget type and the resolved arguments. Two widgets that
 * watch the same camera (the same server, type and arguments) share one recorder, one store and one live process.
 * @param {{ serverId: string, widgetType: string, args: Record<string, unknown> }} camera
 * @returns {string} a name made only of ids (`c` and lowercase hex)
 */
function cameraKey(camera) {
  const crypto = require('crypto');
  const args = camera.args && typeof camera.args === 'object'
    ? Object.fromEntries(Object.keys(camera.args).sort().map((k) => [k, String(camera.args[k] ?? '')]))
    : {};
  const h = crypto.createHash('sha256')
    .update(`${camera.serverId}\n${camera.widgetType}\n${JSON.stringify(args)}`)
    .digest('hex');
  return `c${h.slice(0, 32)}`;
}

module.exports = {
  LIMITS, LIVE_INTERVAL_MS, LIVE_MAX_CONNECTION_MS, LIVE_IDLE_STOP_MS, LIVE_MAX_VIEWERS,
  declaredNumber, clamped, cameraApplies, recordApplies, recordSettings, cameraArgs, cameraKey,
};
