'use strict';

/**
 * Shadow-mode comparison for the collection cutover (plan section 4, phase 4).
 *
 * In shadow mode the poller writes the legacy snapshot as usual and also runs the package path on the same poll.
 * The two snapshots are compared here. Some fields legitimately differ because the two SSH commands ran seconds
 * apart, so they are ignored or compared with a tolerance (the table is documented in
 * docs/plans/os-packages-phase-4.md).
 */

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Tolerance table. The first matching pattern wins; `abs` is an absolute difference in the field's own unit and
 * `rel` a fraction of the larger value. A pattern with `ignore: true` is not compared at all.
 * `*` matches anything that is not a dot or a bracket (so `gpu*` matches `gpu0`).
 */
const TOLERANCES = Object.freeze([
  { pattern: 'sections.cpu_memory.uptimeSeconds', ignore: true },
  { pattern: 'sections.cpu_memory.cpu.usagePercent', abs: 15 },
  { pattern: 'sections.cpu_memory.cpu.cores[*].usagePercent', abs: 15 },
  { pattern: 'sections.cpu_memory.cpu.temperature', abs: 3 },
  { pattern: 'sections.cpu_memory.cpu.temperatureSource', ignore: true },
  { pattern: 'sections.cpu_memory.cpu.temperatureStatus', ignore: true },
  { pattern: 'sections.cpu_memory.memory.usagePercent', abs: 2 },
  { pattern: 'sections.cpu_memory.memory.usedMB', abs: 64 },
  { pattern: 'sections.cpu_memory.memory.availableMB', abs: 64 },
  { pattern: 'sections.cpu_memory.memory.freeMB', abs: 64 },
  { pattern: 'sections.cpu_memory.memory.cachedMB', abs: 64 },
  { pattern: 'sections.network[*].rxBps', ignore: true },
  { pattern: 'sections.network[*].txBps', ignore: true },
  { pattern: 'sections.network[*].state', ignore: true },
  { pattern: 'sections.disks[*].readBps', ignore: true },
  { pattern: 'sections.disks[*].writeBps', ignore: true },
  { pattern: 'sections.services[*].status', ignore: true },
  { pattern: 'metrics.cpu.usage', abs: 15 },
  { pattern: 'metrics.cpu.load1', abs: 1 },
  { pattern: 'metrics.cpu.temp', abs: 3 },
  { pattern: 'metrics.mem.used_pct', abs: 2 },
  { pattern: 'metrics.mem.used_mb', abs: 64 },
  { pattern: 'metrics.swap.used_mb', abs: 64 },
  { pattern: 'metrics.net.rx_bps', rel: 0.5, abs: 1024 },
  { pattern: 'metrics.net.tx_bps', rel: 0.5, abs: 1024 },
  { pattern: 'metrics.disk.read_bps', rel: 0.5, abs: 1024 },
  { pattern: 'metrics.disk.write_bps', rel: 0.5, abs: 1024 },
  { pattern: 'metrics.disk.root_used_pct', abs: 1 },
  { pattern: 'metrics.disk.max_used_pct', abs: 1 },
  { pattern: 'metrics.gpu*.util', abs: 15 },
  { pattern: 'metrics.gpu*.vram_mb', abs: 64 },
  { pattern: 'metrics.gpu*.vram_pct', abs: 5 },
  { pattern: 'metrics.gpu*.temp', abs: 3 },
  { pattern: 'metrics.gpu*.power_w', abs: 10 },
  { pattern: 'metrics.sys.uptime_s', abs: 15 },
]);

const IGNORE_PREFIXES = Object.freeze(['sections.net_rates.', 'sections.disk_io.']);

const compiled = TOLERANCES.map(t => ({
  ...t,
  re: new RegExp('^' + t.pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^.\\[\\]]*') + '$'),
}));

function toleranceFor(path) {
  if (IGNORE_PREFIXES.some(p => path.startsWith(p))) return { ignore: true };
  return compiled.find(t => t.re.test(path)) || null;
}

function flatten(value, prefix, out) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
  } else if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out[prefix] = value;
  }
}

function withinTolerance(a, b, tol) {
  if (a === b) return true;
  if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) return false;
  const diff = Math.abs(a - b);
  if (diff <= (tol.abs || 0)) return true;
  const larger = Math.max(Math.abs(a), Math.abs(b));
  return larger > 0 && diff / larger <= (tol.rel || 0);
}

function snapshotPaths(snap) {
  const out = {};
  flatten((snap && snap.sections) || {}, 'sections', out);
  flatten((snap && snap.metrics) || {}, 'metrics', out);
  // The snapshot's `metrics` section is derived from the same numbers as `metrics`; comparing both doubles the noise.
  for (const key of Object.keys(out)) if (key.startsWith('sections.metrics')) delete out[key];
  return out;
}

/**
 * Compare two snapshots. Returns one human-readable line per difference (empty when they agree).
 * Only `sections` and `metrics` are compared; the collector state holds counters and timestamps by design.
 */
function compareSnapshots(legacy, pkg) {
  const a = snapshotPaths(legacy);
  const b = snapshotPaths(pkg);
  const diffs = [];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of [...keys].sort()) {
    const tol = toleranceFor(key);
    if (tol && tol.ignore) continue;
    const hasA = Object.prototype.hasOwnProperty.call(a, key);
    const hasB = Object.prototype.hasOwnProperty.call(b, key);
    if (!hasA || !hasB) {
      // A volatile field missing on one side (a rate on the first poll of one path) is not a difference.
      if (tol) continue;
      diffs.push(`${key}: ${hasA ? JSON.stringify(a[key]) : 'missing'} vs ${hasB ? JSON.stringify(b[key]) : 'missing'}`);
      continue;
    }
    if (!withinTolerance(a[key], b[key], tol || {})) {
      diffs.push(`${key}: ${JSON.stringify(a[key])} vs ${JSON.stringify(b[key])}`);
    }
  }
  return diffs;
}

/** At most `maxLines` log lines per host per `windowMs`. */
class ShadowLogLimiter {
  constructor({ maxLines = 5, windowMs = 10 * 60 * 1000, now = Date.now } = {}) {
    this.maxLines = maxLines;
    this.windowMs = windowMs;
    this.now = now;
    this.hosts = new Map();
  }

  /** How many lines of `requested` may be logged for this host now (and remember them). */
  take(hostId, requested = 1, now = this.now()) {
    const state = this.hosts.get(hostId);
    if (!state || now - state.since >= this.windowMs) {
      this.hosts.set(hostId, { since: now, lines: 0 });
    }
    const entry = this.hosts.get(hostId);
    const allowed = Math.max(0, Math.min(requested, this.maxLines - entry.lines));
    entry.lines += allowed;
    return allowed;
  }
}

module.exports = { TOLERANCES, compareSnapshots, ShadowLogLimiter };
