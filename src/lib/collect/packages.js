'use strict';

/**
 * Collecting the data of package widgets in the background, the way the poller collects the built-in
 * widgets' sections. Used by poller.js; plain CommonJS with the SSH call injected so it can be tested.
 *
 * A package widget whose `spec.data.source` is `command` runs that command on each server that has
 * one of its widgets on a dashboard, as often as its `cacheSec` allows (never faster than the host is
 * polled), and the shaped result is stored as the host snapshot section `pkg:<widget type>`. The web
 * app only reads that stored section: opening a dashboard never starts an SSH command.
 */

const { findAdapter, getAdapter } = require('../os/registry');
const { parseOutput, shapeData, extractMetrics } = require('../widgets/runtime/data');
const { collectorApplies, notCollected } = require('../widgets/runtime/cond');
const scripts = require('./package-state');

const SECTION_PREFIX = 'pkg:';
const MIN_INTERVAL_SEC = 5;
/** The longest interval a widget's settings may ask for (the largest data.cacheSec a spec may declare). */
const MAX_INTERVAL_SEC = 86400;

/** Snapshot section name for a widget type. */
const sectionFor = (type, instanceId) => (instanceId ? `${SECTION_PREFIX}${type}#${instanceId}` : `${SECTION_PREFIX}${type}`);

/**
 * The collectors for a list of `{ type, spec }` rows (spec as stored JSON): only command-sourced widgets,
 * with their account, interval and timeout. Anything malformed is skipped.
 */
function configOf(row) {
  let config = row.config;
  if (typeof config === 'string') { try { config = JSON.parse(config); } catch { config = {}; } }
  return config && typeof config === 'object' && !Array.isArray(config) ? config : {};
}

function collectorsFrom(rows) {
  const out = [];
  const have = new Set();
  for (const row of rows || []) {
    let spec = row.spec;
    if (typeof spec === 'string') { try { spec = JSON.parse(spec); } catch { continue; } }
    const d = spec && spec.data;
    if (!d || d.source !== 'command' || (d.as !== 'service' && d.as !== 'shell') || typeof d.command !== 'string') continue;
    const config = configOf(row);
    // Level 20: a `when` reads the settings of the widget, so a collector with one runs per widget instance.
    const when = d.when;
    if (d.script) {
      // Version 2: the data comes from a package script. Arguments, the interval and a `when` may come from the settings
      // of the widget, so such a collector runs per widget instance and stores its own section.
      const src = scripts.scriptSource(spec, d.script, row.files);
      if (!src) continue;
      const perInstance = !!(d.args && Object.keys(d.args).length) || !!d.cacheSecFrom || !!when;
      if (perInstance && !row.widget_id) continue;
      let sec = Number(d.cacheSec) || 10;
      if (d.cacheSecFrom) {
        const n = Number(scripts.configValue(config, d.cacheSecFrom));
        if (Number.isFinite(n) && n > 0) sec = Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, n));
      }
      const k = perInstance ? `${row.type}#${row.widget_id}` : String(row.type);
      if (have.has(k)) continue;
      have.add(k);
      out.push({
        type: String(row.type),
        key: k,
        instanceId: perInstance ? String(row.widget_id) : null,
        as: src.as,
        command: '',
        windowsCommand: null,
        script: src,
        args: d.args || {},
        config,
        when,
        parse: d.parse,
        path: d.path,
        map: d.map,
        intervalMs: Math.max(MIN_INTERVAL_SEC, sec) * 1000,
        initialDelayMs: Math.max(0, Number(d.initialDelaySec) || 0) * 1000,
        timeoutMs: Math.min(900, Math.max(1, src.timeoutSec || 20)) * 1000,
        metrics: computedMetrics(spec),
      });
      continue;
    }
    const perInstance = !!when;
    if (perInstance && !row.widget_id) continue;
    const k = perInstance ? `${row.type}#${row.widget_id}` : String(row.type);
    if (have.has(k)) continue;
    have.add(k);
    out.push({
      type: String(row.type),
      key: k,
      instanceId: perInstance ? String(row.widget_id) : null,
      as: d.as,
      command: d.command,
      windowsCommand: typeof d.windowsCommand === 'string' ? d.windowsCommand : null,
      parse: d.parse,
      path: d.path,
      map: d.map,
      config,
      when,
      intervalMs: Math.max(MIN_INTERVAL_SEC, Number(d.cacheSec) || 10) * 1000,
      timeoutMs: Math.min(60, Math.max(1, Number(d.timeoutSec) || 20)) * 1000,
      metrics: computedMetrics(spec),
    });
  }
  return out;
}

/** Does this collector run for the widget instance it belongs to? A `when` reads its settings and the server's fields. */
function applies(collector, server) {
  return collectorApplies(collector.when, collector.config, server);
}

/** The metrics of a spec that are computed from the widget's data (the others name built-in collector metrics). */
function computedMetrics(spec) {
  return Array.isArray(spec && spec.metrics) ? spec.metrics.filter((m) => m && m.from) : [];
}

/**
 * Snapshot-sourced widgets that track statistics computed from their data: `{ type, section, path, map, metrics }`.
 * The poller reads the stored section after each poll and records the numbers.
 */
function snapshotTrackersFrom(rows) {
  const out = [];
  const have = new Set();
  for (const row of rows || []) {
    let spec = row.spec;
    if (typeof spec === 'string') { try { spec = JSON.parse(spec); } catch { continue; } }
    const d = spec && spec.data;
    const metrics = computedMetrics(spec);
    if (!d || d.source !== 'snapshot' || typeof d.section !== 'string' || !metrics.length || have.has(String(row.type))) continue;
    have.add(String(row.type));
    out.push({ type: String(row.type), section: d.section, path: d.path, map: d.map, metrics });
  }
  return out;
}

/** The numbers to record for a collected result (nothing for a failed one). */
function metricsOf(collector, result) {
  return result && result.ok ? extractMetrics(collector.metrics, result.data) : {};
}

/** Is a collector due? `last` is when it last ran (ms) or undefined. A forced poll runs everything. */
function isDue(collector, last, now, force = false, firstSeen = undefined) {
  // A collector with an initial delay (a slow check) first runs once that time has passed since it was first seen.
  if (last === undefined && collector.initialDelayMs) return now - (firstSeen === undefined ? now : firstSeen) >= collector.initialDelayMs;
  return force || last === undefined || now - last >= collector.intervalMs;
}

/**
 * Run one collector. `exec(command, { timeoutMs, stdin })` resolves `{ stdout, stderr, exitCode, timedOut }` for the
 * account the collector needs. Returns what to store: `{ ok: true, data }` or `{ ok: false, error }`.
 */
async function runCollector(collector, platform, exec) {
  // phase 6: widget specs still name only the built-in script platforms. Any other OS package gets the existing clean
  // "not available" result instead of a registry throw.
  if (!['linux', 'windows'].includes(platform)) {
    const adapter = findAdapter(platform);
    return { ok: false, error: `This widget is not available on ${adapter ? adapter.manifest.name : String(platform)} hosts` };
  }
  if (collector.script) return scripts.runScriptCollector(collector, platform, exec);
  const adapter = getAdapter(platform);
  const template = collector[adapter.commandField];
  if (!template) return { ok: false, error: `This widget is not available on ${adapter.manifest.name} hosts` };
  const inv = adapter.execInvocation(template);
  let r;
  try {
    r = await exec(inv.command, { timeoutMs: collector.timeoutMs, stdin: inv.stdin });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 300) };
  }
  const clean = adapter.cleanOutput;
  const stdout = clean(r.stdout);
  const stderr = clean(r.stderr);
  if (r.timedOut) return { ok: false, error: 'The command timed out' };
  if (r.exitCode !== 0) return { ok: false, error: (stderr || stdout).trim().slice(0, 300) || `The command failed (exit ${r.exitCode})` };
  try {
    return { ok: true, data: shapeData(collector, parseOutput(collector.parse, stdout.slice(0, 256 * 1024))) };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 300) };
  }
}

module.exports = { SECTION_PREFIX, stateSectionFor: scripts.stateSectionFor, sectionFor, collectorsFrom, applies, notCollected, snapshotTrackersFrom, metricsOf, isDue, runCollector };
