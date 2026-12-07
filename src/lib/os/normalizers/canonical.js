'use strict';

/**
 * The `canonical` normalizer: the package prints each probe section under the same `@@BOSUN <name>` markers as
 * the legacy collectors, but the body is already the canonical JSON shape core stores (see
 * docs/plans/os-packages-phase-4.md for the schema).
 *
 * Cumulative CPU, network and disk counters are allowed. The section declares its unit, and core diffs the
 * counters against the previous poll here, exactly as the Windows normalizer does with 100 ns counters.
 *
 * Everything is validated defensively: a section that is not valid JSON, is too large, or has the wrong types is
 * dropped with a note in `notes` and never throws. The poller keeps writing the other sections.
 */

const macs = require('../../collect/macs');
const { normalizeFsType } = require('../../collect/fs-type');
const { metricsSection, withSlowMetrics } = require('../../collect/metrics-section');

const MARK = '@@BOSUN ';
const MAX_SECTION_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 5000;
const MAX_CORES = 512;
const MAX_GPUS = 64;

/** Units a counter section may declare, and how many base units one of them is. */
const UNIT_SCALES = Object.freeze({
  bytes: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  ticks: 1,
  ms: 1,
  us: 1e-3,
  ns: 1e-6,
  '100ns': 1e-7,
});

const VIRTUAL_IF = /^(lo|veth|docker|br-|virbr|cni|flannel|cali|tun|tap|kube|vnet)/;

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const numOr = (v, d) => {
  if (v === null || v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const strOr = (v, d = '') => (typeof v === 'string' ? v : d);
const round1 = v => Math.round(v * 10) / 10;
const clampPercent = v => Math.max(0, Math.min(100, v));

/** Split marker output into `{ probe: text }`, the same framing the legacy collectors use. */
function splitSections(stdout) {
  const out = {};
  let cur = null;
  let buf = [];
  for (const line of String(stdout).split('\n')) {
    if (line.startsWith(MARK)) {
      if (cur) out[cur] = buf.join('\n').trim();
      cur = line.slice(MARK.length).trim();
      buf = [];
    } else if (cur) {
      buf.push(line);
    }
  }
  if (cur && cur !== 'end') out[cur] = buf.join('\n').trim();
  delete out.end;
  return out;
}

function parseSection(name, text, notes) {
  const body = String(text === null || text === undefined ? '' : text);
  if (Buffer.byteLength(body) > MAX_SECTION_BYTES) {
    notes.push(`${name}: section is larger than ${MAX_SECTION_BYTES} bytes`);
    return null;
  }
  try {
    return JSON.parse(body);
  } catch {
    notes.push(`${name}: body is not valid JSON`);
    return null;
  }
}

function normalizeStat(v, notes) {
  if (!isObj(v)) {
    notes.push('stat: body is not an object');
    return null;
  }
  const idle = numOr(v.idle, NaN);
  const total = numOr(v.total, NaN);
  if (!Number.isFinite(idle) || !Number.isFinite(total) || idle < 0 || total < 0) {
    notes.push('stat: idle and total must be non-negative numbers');
    return null;
  }
  const cores = [];
  for (const c of (Array.isArray(v.cores) ? v.cores : []).slice(0, MAX_CORES)) {
    if (!isObj(c)) continue;
    const ci = numOr(c.idle, NaN);
    const ct = numOr(c.total, NaN);
    if (!Number.isFinite(ci) || !Number.isFinite(ct)) continue;
    cores.push({ id: c.id, idle: ci, total: ct });
  }
  return {
    idle,
    total,
    threads: numOr(v.threads, cores.length || 1),
    cores,
    unit: strOr(v.unit, 'ticks'),
    uptimeSeconds: numOr(v.uptimeSeconds, undefined),
  };
}

function normalizeMem(v, notes) {
  if (!isObj(v)) {
    notes.push('mem: body is not an object');
    return null;
  }
  const totalMB = numOr(v.totalMB, NaN);
  if (!(totalMB > 0)) {
    notes.push('mem: totalMB must be a positive number');
    return null;
  }
  const availableMB = numOr(v.availableMB, numOr(v.freeMB, 0));
  const usedMB = numOr(v.usedMB, totalMB - availableMB);
  return {
    totalMB,
    usedMB,
    freeMB: numOr(v.freeMB, availableMB),
    availableMB,
    usagePercent: numOr(v.usagePercent, round1((usedMB / totalMB) * 100)),
    swapTotalMB: numOr(v.swapTotalMB, 0),
    swapUsedMB: numOr(v.swapUsedMB, 0),
    cachedMB: numOr(v.cachedMB, 0),
  };
}

/** The load average: three non-negative numbers (1, 5 and 15 minutes), rounded to two decimals. */
function normalizeLoad(v, notes) {
  if (!isObj(v)) {
    notes.push('load: body is not an object');
    return null;
  }
  const load1 = numOr(v.load1, NaN);
  const load5 = numOr(v.load5, NaN);
  const load15 = numOr(v.load15, NaN);
  if (![load1, load5, load15].every(n => Number.isFinite(n) && n >= 0)) {
    notes.push('load: load1, load5 and load15 must be non-negative numbers');
    return null;
  }
  const round2 = n => Math.round(n * 100) / 100;
  return { load1: round2(load1), load5: round2(load5), load15: round2(load15) };
}

function normalizeTemp(v, notes) {
  if (isObj(v)) {
    const celsius = v.celsius === null || v.celsius === undefined ? null : numOr(v.celsius, NaN);
    if (celsius !== null && !Number.isFinite(celsius)) {
      notes.push('temp: celsius must be a number or null');
      return null;
    }
    return { celsius, source: v.source === null || v.source === undefined ? null : strOr(v.source, null) };
  }
  const celsius = numOr(v, NaN);
  if (!Number.isFinite(celsius)) {
    notes.push('temp: body must be an object or a number');
    return null;
  }
  return { celsius, source: null };
}

function counterUnit(v, notes, name) {
  const unit = strOr(v.unit, 'bytes');
  const scale = UNIT_SCALES[unit];
  if (!Number.isFinite(scale)) {
    notes.push(`${name}: unknown counter unit "${unit}"`);
    return null;
  }
  return { unit, scale };
}

function normalizeNetdev(v, notes) {
  if (!isObj(v)) {
    notes.push('netdev: body is not an object');
    return null;
  }
  const unit = counterUnit(v, notes, 'netdev');
  if (!unit) return null;
  const list = isObj(v.interfaces)
    ? Object.entries(v.interfaces).map(([name, c]) => ({ name, ...(isObj(c) ? c : {}) }))
    : v.interfaces;
  if (!Array.isArray(list)) {
    notes.push('netdev: interfaces must be a list or an object');
    return null;
  }
  const ifs = {};
  for (const i of list.slice(0, MAX_ROWS)) {
    if (!isObj(i) || typeof i.name !== 'string' || !i.name) continue;
    const rx = numOr(i.rx, NaN);
    const tx = numOr(i.tx, NaN);
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    ifs[i.name] = { rx, tx, virtual: i.virtual === true };
  }
  if (!Object.keys(ifs).length && list.length) {
    notes.push('netdev: no usable interface rows');
    return null;
  }
  return { ...unit, ifs };
}

function normalizeDiskstats(v, notes) {
  if (!isObj(v)) {
    notes.push('diskstats: body is not an object');
    return null;
  }
  const unit = counterUnit(v, notes, 'diskstats');
  if (!unit) return null;
  const list = isObj(v.devices)
    ? Object.entries(v.devices).map(([name, c]) => ({ name, ...(isObj(c) ? c : {}) }))
    : v.devices;
  if (!Array.isArray(list)) {
    notes.push('diskstats: devices must be a list or an object');
    return null;
  }
  const devices = {};
  for (const d of list.slice(0, MAX_ROWS)) {
    if (!isObj(d) || typeof d.name !== 'string' || !d.name) continue;
    const read = numOr(d.read, NaN);
    const write = numOr(d.write, NaN);
    if (!Number.isFinite(read) || !Number.isFinite(write)) continue;
    devices[d.name] = { read, write };
  }
  if (!Object.keys(devices).length && list.length) {
    notes.push('diskstats: no usable device rows');
    return null;
  }
  return { ...unit, devices };
}

/** One disk row of a df body (a list of rows is normalised by `normalizeDf`); null when it has no size. */
function dfRow(d) {
  if (!isObj(d)) return null;
  const sizeMB = numOr(d.sizeMB, NaN);
  if (!(sizeMB > 0)) return null;
  const availableMB = numOr(d.availableMB, 0);
  const usedMB = numOr(d.usedMB, sizeMB - availableMB);
  return {
    filesystem: strOr(d.filesystem, strOr(d.device, strOr(d.mountPoint, ''))),
    fsType: normalizeFsType(d.fsType),
    sizeMB,
    usedMB,
    availableMB,
    usagePercent: numOr(d.usagePercent, Math.round((usedMB / sizeMB) * 100)),
    mountPoint: strOr(d.mountPoint, ''),
  };
}

/** The most datasets one pool row keeps. */
const MAX_CHILDREN = 500;

function normalizeDf(v, notes) {
  if (!Array.isArray(v)) {
    notes.push('df: body is not a list');
    return null;
  }
  const rows = [];
  for (const d of v.slice(0, MAX_ROWS)) {
    const row = dfRow(d);
    if (!row) continue;
    // A row may carry the rows nested under it (the datasets of a ZFS pool), one level deep.
    if (Array.isArray(d.children)) {
      const children = d.children.slice(0, MAX_CHILDREN).map(dfRow).filter(Boolean);
      if (children.length) row.children = children;
    }
    rows.push(row);
  }
  if (!rows.length) {
    notes.push('df: no usable disk rows');
    return null;
  }
  return rows;
}

/** True for a row that is the root mount or holds it (a pool whose dataset is mounted at /). */
function holdsRoot(d) {
  return d.mountPoint === '/' || (Array.isArray(d.children) && d.children.some(c => c.mountPoint === '/'));
}

function normalizeGpu(v, notes) {
  if (!Array.isArray(v)) {
    notes.push('gpu: body is not a list');
    return null;
  }
  return v.slice(0, MAX_GPUS).map((g, index) => {
    if (!isObj(g)) return null;
    const total = numOr(g.vram_total_mb, 0);
    const used = numOr(g.vram_used_mb, 0);
    return {
      index: numOr(g.index, index),
      name: strOr(g.name, 'GPU'),
      vram_total_mb: total,
      vram_used_mb: used,
      utilization_percent: numOr(g.utilization_percent, 0),
      temperature_c: numOr(g.temperature_c, 0),
      power_watts: numOr(g.power_watts, 0),
      power_limit_watts: g.power_limit_watts === null || g.power_limit_watts === undefined ? null : numOr(g.power_limit_watts, null),
      fan_percent: g.fan_percent === null || g.fan_percent === undefined ? null : numOr(g.fan_percent, null),
      vram_percent: numOr(g.vram_percent, total > 0 ? Math.round((used / total) * 100) : 0),
    };
  }).filter(Boolean);
}

function normalizeIp(v, notes) {
  if (!isObj(v) || !Array.isArray(v.interfaces)) {
    notes.push('ip: body needs an interfaces list');
    return null;
  }
  const interfaces = [];
  for (const i of v.interfaces.slice(0, MAX_ROWS)) {
    if (!isObj(i) || typeof i.name !== 'string' || !i.name) continue;
    interfaces.push({
      name: i.name,
      state: strOr(i.state, 'UNKNOWN'),
      mtu: i.mtu === null || i.mtu === undefined ? null : numOr(i.mtu, null),
      macAddress: strOr(i.macAddress, ''),
      ipv4: Array.isArray(i.ipv4) ? i.ipv4.filter(x => typeof x === 'string') : [],
      ipv6: Array.isArray(i.ipv6) ? i.ipv6.filter(x => typeof x === 'string') : [],
      physical: i.physical === true,
      wireless: i.wireless === true,
      default: i.default === true,
    });
  }
  if (!interfaces.length && v.interfaces.length) {
    notes.push('ip: no usable interface rows');
    return null;
  }
  return {
    interfaces,
    serverIp: typeof v.serverIp === 'string' ? v.serverIp : null,
    defaultInterface: typeof v.defaultInterface === 'string' ? v.defaultInterface : null,
  };
}

function normalizeServices(v, notes) {
  if (!Array.isArray(v)) {
    notes.push('services: body is not a list');
    return null;
  }
  return v.slice(0, MAX_ROWS).map(s => {
    if (!isObj(s) || typeof s.name !== 'string' || !s.name) return null;
    return { name: s.name, status: strOr(s.status, 'stopped'), description: strOr(s.description, ''), enabled: s.enabled === true };
  }).filter(Boolean);
}

function normalizeSystem(v, notes) {
  if (!isObj(v)) {
    notes.push('system: body is not an object');
    return null;
  }
  const threads = numOr(v.cpuThreads, 1);
  return {
    name: strOr(v.name, 'Unknown'),
    id: strOr(v.id, ''),
    version: strOr(v.version, ''),
    codename: strOr(v.codename, ''),
    prettyName: strOr(v.prettyName, strOr(v.name, 'Unknown')),
    kernel: strOr(v.kernel, ''),
    architecture: strOr(v.architecture, ''),
    hostname: strOr(v.hostname, ''),
    cpuModel: strOr(v.cpuModel, 'Unknown').trim(),
    cpuThreads: threads,
    cpuCores: numOr(v.cpuCores, threads) || threads,
  };
}

/** The device a mount's filesystem lives on: an exact match, else the longest device-name prefix (`sda2` -> `sda`). */
function deviceForMount(filesystem, names) {
  const base = String(filesystem || '').replace(/^\/dev\//, '');
  if (!base || base.startsWith('mapper/')) return null;
  if (names.has(base)) return base;
  let best = null;
  for (const n of names) if (base.startsWith(n) && (!best || n.length > best.length)) best = n;
  return best;
}

/**
 * Turn canonical probe sections into the same `{ sections, metrics, state }` snapshot the store expects.
 * `notes` lists the sections that were dropped.
 */
function buildSnapshot(raw, prev, now = Date.now()) {
  const notes = [];
  const sections = {};
  const metrics = {};
  const state = { ...(prev || {}) };
  const present = name => Object.prototype.hasOwnProperty.call(raw || {}, name);
  const section = name => (present(name) ? parseSection(name, raw[name], notes) : undefined);

  const statRaw = section('stat');
  const memRaw = section('mem');
  if (statRaw !== undefined || memRaw !== undefined) {
    const sys = (prev && prev.system) || {};
    const cpu = {
      model: sys.cpuModel || 'Unknown', coreCount: sys.cpuCores || 1, cores: [], threads: sys.cpuThreads || 1,
      usagePercent: null, loadAvg1: 0, loadAvg5: 0, loadAvg15: 0, temperature: null,
    };
    if (statRaw !== undefined && statRaw !== null) {
      const st = normalizeStat(statRaw, notes);
      if (st) {
        cpu.threads = st.threads || cpu.threads;
        if (prev && prev.stat && st.total > prev.stat.total) {
          const dt = st.total - prev.stat.total;
          cpu.usagePercent = round1(clampPercent(((dt - (st.idle - prev.stat.idle)) / dt) * 100));
          metrics['cpu.usage'] = cpu.usagePercent;
        }
        const before = new Map(((prev && prev.stat && prev.stat.cores) || []).map(c => [c.id, c]));
        cpu.cores = st.cores.map(c => {
          const p = before.get(c.id);
          if (!p || c.total <= p.total) return { id: c.id, usagePercent: null };
          const dt = c.total - p.total;
          return { id: c.id, usagePercent: round1(clampPercent(((dt - (c.idle - p.idle)) / dt) * 100)) };
        });
        state.stat = { idle: st.idle, total: st.total, cores: st.cores, unit: st.unit };
        if (st.uptimeSeconds !== undefined) state.uptimeSeconds = st.uptimeSeconds;
      }
    }

    let temp = null;
    if (present('temp')) {
      const t = section('temp');
      if (t !== undefined && t !== null) {
        const normalized = normalizeTemp(t, notes);
        if (normalized) {
          temp = normalized;
          state.temperature = temp;
        }
      }
    } else if (prev && prev.temperature) {
      temp = prev.temperature;
    }
    if (temp) {
      cpu.temperature = temp.celsius === null ? null : round1(temp.celsius);
      cpu.temperatureSource = temp.source;
      cpu.temperatureStatus = temp.celsius === null ? 'no_sensor' : 'ok';
      if (temp.celsius !== null) metrics['cpu.temp'] = round1(temp.celsius);
    }

    // The load average arrives in its own section. A poll that does not carry it (another tier) keeps the last one.
    let load = null;
    if (present('load')) {
      const l = section('load');
      if (l !== undefined && l !== null) {
        load = normalizeLoad(l, notes);
        if (load) state.load = load;
      }
    }
    if (!load && prev && prev.load) load = prev.load;
    if (load) {
      Object.assign(cpu, { loadAvg1: load.load1, loadAvg5: load.load5, loadAvg15: load.load15 });
      metrics['cpu.load1'] = load.load1;
    }

    let memory = null;
    if (memRaw !== undefined && memRaw !== null) {
      memory = normalizeMem(memRaw, notes);
      if (memory) {
        metrics['mem.used_pct'] = memory.usagePercent;
        metrics['mem.used_mb'] = memory.usedMB;
        if (memory.swapTotalMB > 0) metrics['swap.used_mb'] = memory.swapUsedMB;
        state.memory = memory;
      }
    } else if (prev && prev.memory) {
      memory = prev.memory;
    }
    sections.cpu_memory = { cpu, memory: memory || (prev && prev.memory) || null, uptimeSeconds: state.uptimeSeconds ?? null };
  }

  if (present('netdev')) {
    const netRaw = section('netdev');
    const net = netRaw !== undefined && netRaw !== null ? normalizeNetdev(netRaw, notes) : null;
    if (net) {
      const t = now / 1000;
      const rates = {};
      let rxTotal = 0;
      let txTotal = 0;
      if (prev && prev.net && t > prev.net.t && prev.net.unit === net.unit) {
        const dt = t - prev.net.t;
        for (const [name, c] of Object.entries(net.ifs)) {
          const p = prev.net.ifs[name];
          if (!p || c.rx < p.rx || c.tx < p.tx) continue; // new interface or counter reset
          rates[name] = {
            rxBps: Math.round(((c.rx - p.rx) * net.scale) / dt),
            txBps: Math.round(((c.tx - p.tx) * net.scale) / dt),
          };
          if (!c.virtual && !VIRTUAL_IF.test(name)) {
            rxTotal += rates[name].rxBps;
            txTotal += rates[name].txBps;
          }
        }
        metrics['net.rx_bps'] = rxTotal;
        metrics['net.tx_bps'] = txTotal;
      }
      state.net = { t, ifs: net.ifs, unit: net.unit, scale: net.scale };
      state.netRates = rates;
      sections.net_rates = { rates, rxBps: rxTotal, txBps: txTotal };
    }
  }

  if (present('ip')) {
    const ipRaw = section('ip');
    const probe = ipRaw !== undefined && ipRaw !== null ? normalizeIp(ipRaw, notes) : null;
    if (probe) {
      const rates = state.netRates || {};
      sections.network = probe.interfaces.map(i => ({
        ...i,
        rxBps: rates[i.name] ? rates[i.name].rxBps : null,
        txBps: rates[i.name] ? rates[i.name].txBps : null,
      }));
      const main = probe.interfaces.find(i => i.default)
        || probe.interfaces.find(i => i.physical && i.state === 'UP' && i.ipv4.length)
        || probe.interfaces.find(i => i.ipv4.length);
      if (main) sections.network_headline = { name: main.name, ipv4: main.ipv4[0] ?? null, state: main.state, macAddress: main.macAddress };
      sections.nics = macs.pickMacs(probe.interfaces.map(i => ({
        name: i.name, mac: i.macAddress, physical: i.physical, wireless: i.wireless, up: i.state === 'UP', ipv4: i.ipv4,
      })), probe.serverIp);
    }
  }

  if (present('gpu')) {
    const gpuRaw = section('gpu');
    const gpus = gpuRaw !== undefined && gpuRaw !== null ? normalizeGpu(gpuRaw, notes) : null;
    if (gpus) {
      sections.gpus = gpus;
      for (const g of gpus) {
        metrics[`gpu${g.index}.util`] = g.utilization_percent;
        metrics[`gpu${g.index}.vram_mb`] = g.vram_used_mb;
        metrics[`gpu${g.index}.vram_pct`] = g.vram_percent;
        metrics[`gpu${g.index}.temp`] = g.temperature_c;
        metrics[`gpu${g.index}.power_w`] = g.power_watts;
      }
    }
  }

  if (present('diskstats')) {
    const diskRaw = section('diskstats');
    const disk = diskRaw !== undefined && diskRaw !== null ? normalizeDiskstats(diskRaw, notes) : null;
    if (disk) {
      const t = now / 1000;
      const rates = {};
      if (prev && prev.diskio && t > prev.diskio.t && prev.diskio.unit === disk.unit) {
        const dt = t - prev.diskio.t;
        for (const [name, c] of Object.entries(disk.devices)) {
          const p = prev.diskio.devices[name];
          if (!p || c.read < p.read || c.write < p.write) continue; // new device or counter reset
          rates[name] = {
            readBps: Math.round(((c.read - p.read) * disk.scale) / dt),
            writeBps: Math.round(((c.write - p.write) * disk.scale) / dt),
          };
        }
        let readBps = 0;
        let writeBps = 0;
        for (const r of Object.values(rates)) {
          readBps += r.readBps;
          writeBps += r.writeBps;
        }
        metrics['disk.read_bps'] = readBps;
        metrics['disk.write_bps'] = writeBps;
      }
      state.diskio = { t, devices: disk.devices, unit: disk.unit, scale: disk.scale };
      state.diskRates = rates;
      sections.disk_io = {
        readBps: metrics['disk.read_bps'] ?? 0, writeBps: metrics['disk.write_bps'] ?? 0,
        devices: Object.entries(rates).map(([name, r]) => ({ name, ...r })),
      };
    }
  }

  if (present('df')) {
    const dfRaw = section('df');
    const disks = dfRaw !== undefined && dfRaw !== null ? normalizeDf(dfRaw, notes) : null;
    if (disks) {
      const rates = state.diskRates || {};
      const names = new Set(Object.keys(rates));
      const ordered = disks.sort((x, y) => holdsRoot(y) - holdsRoot(x) || (y.sizeMB || 0) - (x.sizeMB || 0));
      sections.disks = ordered.map(d => {
        const dev = deviceForMount(d.filesystem, names);
        return dev ? { ...d, readBps: rates[dev].readBps, writeBps: rates[dev].writeBps } : d;
      });
      const root = ordered.find(holdsRoot);
      if (root) metrics['disk.root_used_pct'] = root.usagePercent;
      if (ordered.length) metrics['disk.max_used_pct'] = Math.max(...ordered.map(d => d.usagePercent));
    }
  }

  if (present('services')) {
    const servicesRaw = section('services');
    const services = servicesRaw !== undefined && servicesRaw !== null ? normalizeServices(servicesRaw, notes) : null;
    if (services) sections.services = services;
  }

  if (present('system')) {
    const systemRaw = section('system');
    const sys = systemRaw !== undefined && systemRaw !== null ? normalizeSystem(systemRaw, notes) : null;
    if (sys) {
      sections.system = sys;
      state.system = sys;
    }
  }

  sections.metrics = metricsSection(withSlowMetrics(metrics, state), state.uptimeSeconds);
  return { sections, metrics, state, notes };
}

module.exports = {
  name: 'canonical',
  splitSections,
  buildSnapshot,
  UNIT_SCALES,
  MAX_SECTION_BYTES,
  _internal: { parseSection, normalizeStat, normalizeMem, normalizeNetdev, normalizeDiskstats, normalizeDf, normalizeGpu, normalizeIp, normalizeServices, normalizeSystem, normalizeTemp, deviceForMount },
};
