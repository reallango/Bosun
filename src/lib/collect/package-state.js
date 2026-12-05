'use strict';

/**
 * Package widgets that use host scripts (spec version 2), on the poller's side: scripts that produce a widget's data and
 * "state probes" that detect what a widget needs to know about a host (is the service installed, which version, ...).
 * Plain CommonJS with the SSH call injected, like packages.js, so it can be tested without a host.
 *
 * The script text comes from the package files stored in the database (`widget_packages.files`). Parameters are
 * validated against the script's declaration and reach it as data (see widgets/runtime/script-run.js).
 */

const { findAdapter, getAdapter, listAdapters } = require('../os/registry');
const { parseOutput, shapeData } = require('../widgets/runtime/data');
const { buildScriptInvocation, parseStateOutput, scriptFileFor, validateParamValues } = require('../widgets/runtime/script-run');
const { composeScript, includePathsFor } = require('../widgets/runtime/script-compose');
const { collectorApplies } = require('../widgets/runtime/cond');

const STATE_SUFFIX = ':state';
const MIN_PERIOD_SEC = 5;

// phase 6: widget specs still name only the built-in script platforms. Any other OS package gets the existing clean
// "not available" result instead of a registry throw.
const WIDGET_PLATFORM_IDS = ['linux', 'windows'];
const widgetPlatformSupported = (platform) => WIDGET_PLATFORM_IDS.includes(platform);
const platformName = (platform) => {
  const adapter = findAdapter(platform);
  return adapter ? adapter.manifest.name : String(platform);
};

/** The snapshot section a package's state probe is stored in; a probe with a `when` is per widget instance. */
const stateSectionFor = (type, instanceId) => (instanceId ? `pkg:${type}${STATE_SUFFIX}#${instanceId}` : `pkg:${type}${STATE_SUFFIX}`);

function parseJson(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
}

/** The text of a script for each platform it supports, from the package's stored files, or null when the script is unknown. */
function scriptSource(spec, scriptId, filesRaw) {
  const script = spec && spec.scripts && spec.scripts[scriptId];
  const files = parseJson(filesRaw);
  if (!script || !files || typeof files !== 'object') return null;
  const texts = {};
  for (const adapter of listAdapters()) {
    const platform = adapter.id;
    const file = scriptFileFor(script, platform);
    if (file && typeof files[file] !== 'string') return null;   // a declared file that the package does not hold
    if (!file) { texts[platform] = null; continue; }
    const fragments = [];
    for (const fragment of includePathsFor(script, platform)) {
      if (typeof files[fragment] !== 'string') return null;   // an included file that the package does not hold
      fragments.push(files[fragment]);
    }
    texts[platform] = composeScript(files[file], fragments);
  }
  return { as: script.as, timeoutSec: script.timeoutSec, params: script.params || {}, texts };
}

/** Argument values from a widget instance's settings (`config.<key>`); a setting that is not set falls back to the parameter's default. */
/** A settings value by path (`config.vm.usable_csv` reads `config.vm.usable_csv`). */
function configValue(config, path) {
  const parts = String(path || '').replace(/^config\./, '').split('.');
  let cur = config;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function resolveArgs(argMap, params, config) {
  const values = {};
  for (const [name, path] of Object.entries(argMap || {})) {
    const v = configValue(config, path);
    const dflt = params[name] && params[name].default;
    values[name] = v === undefined || v === null || v === '' ? dflt : v;
  }
  return values;
}

/** The command (and stdin) for a script on a platform, wrapped for exec. */
function invocationFor(source, platform, values, credentials) {
  if (!widgetPlatformSupported(platform)) return null;
  const adapter = getAdapter(platform);
  const text = source.texts[adapter.id];
  if (!text) return null;
  const stdinParams = Object.entries(source.params || {}).filter(([, p]) => p.type === 'text').map(([n]) => n);
  const inv = buildScriptInvocation(adapter.id, text, values, { ...(credentials ? { credentials } : {}), stdinParams });
  // On Windows buildScriptInvocation returns the PowerShell text; it goes to the host on stdin.
  return adapter.execInvocation(inv.command, { stdin: inv.stdin });
}

/** The secret values inside a BOSUN_CRED_* value (the last tab-separated column of each line). */
function credentialSecrets(credentials) {
  const out = [];
  for (const value of Object.values(credentials || {})) {
    for (const line of String(value).split('\n')) {
      const token = line.split('\t').pop();
      if (token && token.length >= 4) out.push(token);
    }
  }
  return out;
}

const clean = (platform) => {
  const adapter = findAdapter(platform);
  return adapter ? adapter.cleanOutput : (value) => String(value || '');
};

/**
 * Run a collector whose data comes from a package script. Same result shape as runCollector:
 * `{ ok: true, data }` or `{ ok: false, error }`.
 */
async function runScriptCollector(collector, platform, exec) {
  const src = collector.script;
  let inv;
  try {
    const values = validateParamValues(src.params, resolveArgs(collector.args, src.params, collector.config));
    inv = invocationFor(src, platform, values);
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 300) };
  }
  if (!inv) return { ok: false, error: `This widget is not available on ${platformName(platform)} hosts` };
  let r;
  try {
    r = await exec(inv.command, { timeoutMs: collector.timeoutMs, stdin: inv.stdin });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 300) };
  }
  const c = clean(platform);
  const stdout = c(r.stdout);
  const stderr = c(r.stderr);
  if (r.timedOut) return { ok: false, error: 'The script timed out' };
  if (r.exitCode !== 0) return { ok: false, error: (stderr || stdout).trim().slice(0, 300) || `The script failed (exit ${r.exitCode})` };
  try {
    return { ok: true, data: shapeData(collector, parseOutput(collector.parse, stdout.slice(0, 256 * 1024))) };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 300) };
  }
}

/** State probes of the widgets in `rows` ({ type, spec, files }), one per widget type. */
function stateProbesFrom(rows) {
  const out = [];
  const seen = new Set();
  for (const row of rows || []) {
    const type = String(row.type);
    const spec = parseJson(row.spec);
    const st = spec && spec.state;
    if (!st || typeof st.script !== 'string' || !st.fields) continue;
    const src = scriptSource(spec, st.script, row.files);
    const runtime = st.runtime === 'registry';
    if (!src || (!runtime && Object.keys(src.params).length)) continue;   // a probe takes no parameters
    // Level 20: a `when` reads the settings of the widget, so a probe with one runs per widget instance.
    const when = st.when;
    if (when && !row.widget_id) continue;
    const key = when ? `${type}#${row.widget_id}` : type;
    if (seen.has(key)) continue;
    seen.add(key);
    const config = parseJson(row.config);
    out.push({
      type,
      key,
      instanceId: when ? String(row.widget_id) : null,
      packageId: String(row.package_id || ''),
      script: src,
      fields: st.fields,
      runtime: runtime ? 'registry' : undefined,
      cacheSec: Number(st.cacheSec) || 0,
      config: config && typeof config === 'object' && !Array.isArray(config) ? config : {},
      when,
      periodMs: Math.max(MIN_PERIOD_SEC, Number(st.periodSec) || 60) * 1000,
      initialDelayMs: Math.max(0, Number(st.initialDelaySec) || 0) * 1000,
      timeoutMs: Math.min(900, Math.max(1, src.timeoutSec || 60)) * 1000,
    });
  }
  return out;
}

/** Does this probe run for the widget instance it belongs to? A `when` reads its settings and the server's fields. */
function probeApplies(probe, server) {
  return collectorApplies(probe.when, probe.config, server);
}

/**
 * Is a probe due? `last` is when it last ran, `firstSeen` when this process first saw the widget on the host. A probe with
 * an initial delay (a slow check) first runs after that delay, also on a forced poll; later forced polls run it at once.
 */
function isStateDue(probe, last, firstSeen, now, force = false) {
  if (last === undefined) return now - (firstSeen === undefined ? now : firstSeen) >= probe.initialDelayMs;
  return force || now - last >= probe.periodMs;
}

/** Run a probe: `{ ok: true, data }` with the typed object, or `{ ok: false, error }`. */
async function runStateProbe(probe, platform, exec, values = {}, credentials, opts = {}) {
  const inv = invocationFor(probe.script, platform, values, credentials);
  if (!inv) return { ok: false, error: `This widget is not available on ${platformName(platform)} hosts` };
  let r;
  try {
    r = await exec(inv.command, { timeoutMs: probe.timeoutMs, stdin: inv.stdin });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 300) };
  }
  const c = clean(platform);
  const secrets = credentialSecrets(credentials);
  const scrub = (s) => secrets.reduce((acc, v) => acc.split(v).join('***'), String(s || ''));
  const stdout = scrub(c(r.stdout));
  const stderr = scrub(c(r.stderr));
  // A registry probe leaves its local image list on stdout; the poller reads that line and asks the registry itself.
  const extra = credentials || opts.captureStdout ? { stdout } : {};
  if (r.timedOut) return { ok: false, error: 'The probe timed out', ...extra };
  if (r.exitCode !== 0) return { ok: false, error: (stderr || stdout).trim().slice(0, 300) || `The probe failed (exit ${r.exitCode})`, ...extra };
  return { ok: true, data: parseStateOutput(stdout.slice(0, 256 * 1024), probe.fields), ...extra };
}

module.exports = { STATE_SUFFIX, stateSectionFor, scriptSource, configValue, resolveArgs, runScriptCollector, stateProbesFrom, probeApplies, isStateDue, runStateProbe, credentialSecrets };
