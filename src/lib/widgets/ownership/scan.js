'use strict';

/**
 * The package side of the ownership scan: which widget types declare one (`spec.ownership.scan`), when it is due, and how
 * its JSON is read. Plain CommonJS with the exec call injected, like collect/packages.js, so it is testable without a host.
 *
 * Nothing here knows what Docker is. A package declares
 *   "ownership": { "scan": "<script id>", "intervalSec": 300 }
 * in its widget spec; the poller runs that script on each server that has the widget type and feeds the result to the
 * pure `reconcile` function. The table it fills never authorizes anything.
 */

const { scriptSource } = require('../../collect/package-state');

const DEFAULT_INTERVAL_SEC = 300;
const MIN_INTERVAL_SEC = 30;

function parseJson(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
}

/** A widget config from the database: `widgets.config` is a JSON object, but a string that itself holds JSON is accepted. */
function configFrom(v) {
  let config = parseJson(v);
  for (let i = 0; i < 2 && typeof config === 'string'; i++) config = parseJson(config);
  return config && typeof config === 'object' && !Array.isArray(config) ? config : {};
}

/**
 * The ownership scanners of the widgets in `rows` (their type, spec and stored file map), one per widget type. A
 * malformed spec or a missing script is skipped.
 */
function scannersFrom(rows) {
  const out = [];
  const have = new Set();
  for (const row of rows || []) {
    const type = String(row.type || '');
    if (!type || have.has(type)) continue;
    const spec = parseJson(row.spec);
    const o = spec && spec.ownership;
    if (!o || typeof o.scan !== 'string') continue;
    const src = scriptSource(spec, o.scan, row.files);
    if (!src) continue;
    const remove = typeof o.remove === 'string' ? scriptSource(spec, o.remove, row.files) : null;
    const sec = Math.max(MIN_INTERVAL_SEC, Number(o.intervalSec) || DEFAULT_INTERVAL_SEC);
    have.add(type);
    out.push({
      type, script: src, remove, config: configFrom(row.config),
      intervalMs: sec * 1000, timeoutMs: Math.min(900, Math.max(1, src.timeoutSec || 60)) * 1000,
    });
  }
  return out;
}

/** Is a scanner due? `last` is when it last ran (ms) or undefined; a forced poll runs it now. */
function isDue(scanner, last, now, force = false) {
  return force || last === undefined || now - last >= scanner.intervalMs;
}

/** Run one scanner and return `{ ok, objects }`; never throws. */
async function runScan(scanner, platform, exec) {
  // Loaded lazily: collect/packages.js is also required by the poller, and this keeps the dependency one-way.
  const { runCollector } = require('../../collect/packages');
  const collector = {
    type: scanner.type, key: scanner.type, instanceId: null, as: scanner.script.as,
    commands: {}, script: scanner.script, args: {}, config: {}, parse: 'json',
    intervalMs: scanner.intervalMs, initialDelayMs: 0, timeoutMs: scanner.timeoutMs, metrics: [],
  };
  const r = await runCollector(collector, platform, exec);
  if (!r || !r.ok) return { ok: false, error: (r && r.error) || 'the ownership scan failed' };
  const objects = Array.isArray(r.data) ? r.data : (r.data && Array.isArray(r.data.objects) ? r.data.objects : null);
  if (!objects) return { ok: false, error: 'the ownership scan did not return an objects list' };
  return { ok: true, objects };
}

/** Remove one object the orphan sweep selected. The script checks the labels again on the host before removing. */
async function runRemove(scanner, platform, exec, values) {
  if (!scanner.remove) return { ok: false, error: 'the package has no ownership remove script' };
  const { runCollector } = require('../../collect/packages');
  const collector = {
    type: scanner.type, key: scanner.type, instanceId: null, as: scanner.remove.as,
    commands: {}, script: scanner.remove, args: { kind: 'kind', name: 'name', owner: 'owner', id: 'id' },
    config: values, parse: 'json', intervalMs: scanner.intervalMs, initialDelayMs: 0,
    timeoutMs: Math.min(900, Math.max(1, scanner.remove.timeoutSec || 120)) * 1000, metrics: [],
  };
  const r = await runCollector(collector, platform, exec);
  if (!r || !r.ok) return { ok: false, error: (r && r.error) || 'the ownership removal failed' };
  return { ok: true, data: r.data };
}

module.exports = { scannersFrom, isDue, runScan, runRemove, DEFAULT_INTERVAL_SEC, MIN_INTERVAL_SEC };
