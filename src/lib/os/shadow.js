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
  { pattern: 'sections.cpu_memory.cpu.loadAvg1', abs: 1 },
  { pattern: 'sections.cpu_memory.cpu.loadAvg5', abs: 1 },
  { pattern: 'sections.cpu_memory.cpu.loadAvg15', abs: 1 },
  // The package sensor (x86_pkg_temp) is real but spiky: measured on an i5-7260U host, 40 samples ranged 41-53 C
  // (mean 43) and two reads 150 ms apart differed by up to 8 C, in both directions. Both paths pick the sensor with the
  // same code, so a value difference is only the two reads happening at different instants. The value tolerance is
  // therefore wide (it still catches a unit error such as degrees against millidegrees), and which sensor was chosen
  // (`temperatureSource`) is compared exactly: that is what shows the package path reading a different zone.
  { pattern: 'sections.cpu_memory.cpu.temperature', abs: 20 },
  { pattern: 'sections.cpu_memory.cpu.temperatureStatus', ignore: true },
  { pattern: 'sections.disks[*].usedMB', abs: 64 },
  { pattern: 'sections.disks[*].availableMB', abs: 64 },
  { pattern: 'sections.disks[*].usagePercent', abs: 1 },
  // Memory moves between two reads on a busy host (seen on the test hosts: used 5618 vs 5509, free 290 vs 415, and
  // 2049 vs 1967 on the Windows VM, which runs nested guests), so the megabyte fields allow 256 MB. A parsing
  // mistake (free against available, kB against MB) is off by gigabytes, so it is still caught.
  { pattern: 'sections.cpu_memory.memory.usagePercent', abs: 2 },
  { pattern: 'sections.cpu_memory.memory.usedMB', abs: 256 },
  { pattern: 'sections.cpu_memory.memory.availableMB', abs: 256 },
  { pattern: 'sections.cpu_memory.memory.freeMB', abs: 256 },
  { pattern: 'sections.cpu_memory.memory.cachedMB', abs: 256 },
  { pattern: 'sections.network[*].rxBps', ignore: true },
  { pattern: 'sections.network[*].txBps', ignore: true },
  { pattern: 'sections.network[*].state', ignore: true },
  { pattern: 'sections.disks[*].readBps', ignore: true },
  { pattern: 'sections.disks[*].writeBps', ignore: true },
  { pattern: 'sections.services[*].status', ignore: true },
  { pattern: 'metrics.cpu.usage', abs: 15 },
  { pattern: 'metrics.cpu.load1', abs: 1 },
  { pattern: 'metrics.cpu.temp', abs: 20 },
  { pattern: 'metrics.mem.used_pct', abs: 2 },
  { pattern: 'metrics.mem.used_mb', abs: 256 },
  { pattern: 'metrics.swap.used_mb', abs: 64 },
  { pattern: 'metrics.net.rx_bps', rel: 0.5, abs: 1024 },
  { pattern: 'metrics.net.tx_bps', rel: 0.5, abs: 1024 },
  // Disk throughput is a rate over the time since the previous sample, and the two paths sample at different moments
  // (45845 vs 22141 B/s was seen on an idle host), so like sections.disks[*].readBps it is not compared.
  { pattern: 'metrics.disk.read_bps', ignore: true },
  { pattern: 'metrics.disk.write_bps', ignore: true },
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
 *
 * `opts.skipMissingInLegacy` is for the package path's first poll, which runs every tier while the legacy snapshot of
 * that poll only has the tiers that were due on its own schedule: a path the legacy side did not collect is then not a
 * difference. Everywhere else a field only the package path produces is a real gap and is reported.
 */
function compareSnapshots(legacy, pkg, opts = {}) {
  const a = snapshotPaths(legacy);
  const b = snapshotPaths(pkg);
  const diffs = [];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of [...keys].sort()) {
    const tol = toleranceFor(key);
    if (tol && tol.ignore) continue;
    const hasA = Object.prototype.hasOwnProperty.call(a, key);
    const hasB = Object.prototype.hasOwnProperty.call(b, key);
    if (!hasA && opts.skipMissingInLegacy) continue;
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

/**
 * The probes the package path runs on its first shadow poll (and on the first one after its state was dropped): every
 * tier that is not held back by an initial delay, like a forced legacy poll. Without this the package path only gets
 * the probes that happen to be due on the legacy schedule, so the slow tier (`system`: CPU model, core count) stays
 * unread for minutes while the legacy path already has it from earlier polls, and every poll reports a difference.
 *
 * @param {Array<{probes: string[], initialDelayMs?: number}>} tiers the collector's tiers
 * @returns {string[]}
 */
function firstShadowProbes(tiers) {
  const probes = [];
  for (const tier of Array.isArray(tiers) ? tiers : []) if (!tier.initialDelayMs) probes.push(...tier.probes);
  return probes;
}

module.exports = { TOLERANCES, compareSnapshots, ShadowLogLimiter, firstShadowProbes };
