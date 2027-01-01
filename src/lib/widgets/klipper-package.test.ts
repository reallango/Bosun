import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import type { AddressInfo, Socket } from 'net';
import { validateFiles, validateManifest, validateScriptFiles } from './package-manifest';
import { buildScriptInvocation } from './runtime/script-run';
import { composeScript, includePathsFor } from './runtime/script-compose';
import { evalCond, getPath } from './runtime/spec';
import type { Block, StatItem } from './runtime/spec-v2';
import { pickAdaptive, visibleInfo } from './runtime/adaptive';
import { fitsBox, heightClassFor, sizeClassFor } from './runtime/size';
import { sizeInPixels, toGridSize } from '@/lib/widgets/min-sizes';
import { tileMinWidth } from './runtime/arrangement';
import { extractMetrics } from './runtime/data';
import { resolveScriptArgs } from './runtime/script-action';
import { actionApplies } from './runtime/layout';
import { formatValue } from './runtime/number-format';
import { WIDGET_API_LEVEL } from './api-level';
import { supportsPlatform } from '@/components/widgets/registry-loader';
import type { WidgetDefinition } from '@/types/widget';
import { askGuard, type ActiveGuard } from '@/lib/servers/busy-guard';
import type { GuardSpec } from './runtime/spec';
import type { ScriptSpec } from './runtime/spec-v2';

/**
 * `askGuard` asks a guard by running its script on the server. That host run is the only thing faked here: it runs this
 * package's real `guard` script, composed as the host receives it, against the fake Moonraker below, so what `askGuard`
 * reads is a real answer from the real script.
 */
const hostRun = {
  answer: null as null | ((args: Record<string, unknown>) => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>),
};
vi.mock('@/lib/widgets/runtime/execute', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/widgets/runtime/execute')>();
  return {
    ...actual,
    runScript: async (_serverId: string, _loaded: unknown, _scriptId: string, args: Record<string, unknown>) =>
      (hostRun.answer
        ? hostRun.answer(args)
        : { exitCode: 1, stdout: '', stderr: 'the host run is not faked here', timedOut: false }),
  };
});

const pkg = path.join(process.cwd(), 'widgets', 'klipper');
const raw = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;
const hasPython = spawnSync('python3', ['-V']).status === 0;

function filesIn(folder: string, base = folder): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(folder)) {
    const p = path.join(folder, name);
    const rel = path.relative(base, p).split(path.sep).join('/');
    if (fs.statSync(p).isDirectory()) Object.assign(out, filesIn(p, base));
    else if (rel !== 'manifest.json') out[rel] = fs.readFileSync(p, 'utf8');
  }
  return out;
}

/** A script as the host receives it: the package file with its included fragment. */
function composed(id: string): string {
  const script = raw.widgets[0].spec.scripts[id] as { files: Record<string, string>; include: Record<string, string[]> };
  const fragments = includePathsFor(script as never, 'linux').map(p => fs.readFileSync(path.join(pkg, p), 'utf8'));
  return composeScript(fs.readFileSync(path.join(pkg, script.files.linux), 'utf8'), fragments);
}

/**
 * The widget API level a manifest needs, derived from the spec keys it uses. This is the same computation as
 * `bundled-levels.test.ts` (which follows the history table in `widgets/README.md`), repeated here because that test
 * only covers the packages listed in `widgets/bundled.json`, and Klipper is not one of them: it needs a printer.
 */
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const given = (o: Obj, k: string) => o[k] !== undefined;

interface Size { w: number; h: number }
const size = (v: unknown): Size | null => {
  if (!isObj(v)) return null;
  const w = Number(v.w);
  const h = Number(v.h);
  return Number.isFinite(w) && Number.isFinite(h) ? { w, h } : null;
};

/** The level one block asks for (a stat block alone is level 4, its newer keys add more). */
function blockLevel(b: Obj, widgetDefault: Size | null): number {
  let level = 0;
  const bump = (n: number) => { level = Math.max(level, n); };
  // Level 20: a block may read a path outside the widget's data (its settings or state), which older versions cannot.
  if (typeof b.path === 'string' && /^(config|state|server|lookups|collect)\./.test(b.path)) bump(20);
  const items = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
  const itemLevel = (item: Obj, gauge: boolean) => {
    for (const it of [item, ...items(item.alternatives)]) {
      if (given(it, 'trend') || given(it, 'bar') || given(it, 'unit') || given(it, 'thresholds')) bump(7);
      if (given(it, 'emphasis') || given(it, 'decimals')) bump(8);
      if (given(it, 'count') || given(it, 'format')) bump(10);
      if (given(it, 'when') || given(it, 'alternatives')) bump(11);
      // A gauge item's own "format" arrived with the levels that added the ring keys.
      if (gauge && given(it, 'format')) bump(10);
    }
  };
  // Level 27: a row of a meters, gauges or table block can expand to a list of its own.
  if (given(b, 'expand')) bump(27);
  // Level 31: a files block may map its boot (Unraid flash drive) dataset and action variants.
  if (given(b, 'boot')) bump(31);
  // Level 25: a block or one of its fields can hide below a height class.
  if (given(b, 'hideBelowHeight') || given(b, 'showBelowHeight')) bump(25);
  for (const it of items(b.items)) if (given(it, 'hideBelowHeight') || ((b.type === 'gauges' || b.type === 'stat') && given(it, 'hideBelow'))) bump(25);
  switch (b.type) {
    case 'stat': {
      bump(4);
      if (given(b, 'size') || given(b, 'minItemWidth') || given(b, 'columns')) bump(8);
      if (given(b, 'footer')) bump(11);
      for (const it of items(b.items)) itemLevel(it, false);
      for (const f of items(b.footer)) if (given(f, 'format')) bump(13);
      break;
    }
    case 'gauges': {
      bump(7);
      if (given(b, 'size') || given(b, 'minItemWidth') || given(b, 'columns') || given(b, 'thickness')) bump(8);
      if (given(b, 'footer')) bump(11);
      if (given(b, 'path') && given(b, 'item')) bump(13);
      for (const it of items(b.items)) itemLevel(it, true);
      if (isObj(b.item)) itemLevel(b.item, true);
      for (const f of items(b.footer)) if (given(f, 'format')) bump(13);
      break;
    }
    case 'meters': {
      bump(10);
      if (given(b, 'layout')) bump(11);
      if (b.layout === 'columns') bump(17);
      if (isObj(b.item)) itemLevel(b.item, false);
      break;
    }
    case 'info': {
      bump(11);
      for (const it of items(b.items)) if (given(it, 'format')) bump(13);
      break;
    }
    case 'tabs': {
      for (const t of items(b.tabs)) {
        if (given(t, 'count')) bump(4);
        if (Array.isArray(t.blocks)) for (const inner of t.blocks) if (isObj(inner)) bump(blockLevel(inner, widgetDefault));
      }
      break;
    }
    case 'section': {
      if (Array.isArray(b.blocks)) for (const inner of b.blocks) if (isObj(inner)) bump(blockLevel(inner, widgetDefault));
      break;
    }
    case 'editor': {
      if (b.open === 'dialog') bump(4);
      if (given(b, 'tabs') || given(b, 'review')) bump(14);
      if (Array.isArray(b.fields)) for (const f of b.fields) {
        if (!isObj(f)) continue;
        if (given(f, 'credentialsKind')) bump(12);
        if (['tab', 'default', 'suggest', 'defaultFrom', 'validate', 'elevated', 'bulk', 'templates'].some(k => given(f, k))) bump(14);
        const cols = Array.isArray(f.columns) ? f.columns : [];
        for (const c of cols) if (isObj(c) && ['advanced', 'custom', 'validate'].some(k => given(c, k))) bump(14);
        if (given(f, 'conflict')) bump(14);
        if (f.input === 'catalog') bump(28);
      }
      const submits = Array.isArray(b.submits) ? b.submits : [];
      for (const s of submits) if (isObj(s) && given(s, 'onlyWhenElevated')) bump(14);
      break;
    }
    // Level 36: the camera of the widget, the columns layout and the upload block.
    case 'camera': bump(36); break;
    case 'columns': {
      bump(36);
      if (Array.isArray(b.columns)) for (const col of b.columns) {
        if (isObj(col) && Array.isArray(col.blocks)) for (const inner of col.blocks) if (isObj(inner)) bump(blockLevel(inner, widgetDefault));
      }
      break;
    }
    case 'upload': bump(36); break;
    case 'credentials': bump(12); break;
    case 'gates': bump(16); break;
    case 'terminal': bump(18); break;
    case 'view': if (isObj(b.view)) bump(viewLevel(b.view, widgetDefault)); break;
    default: break;
  }
  return level;
}

/** The level a view asks for, wherever a view can nest. */
function viewLevel(view: Obj, widgetDefault: Size | null): number {
  let level = 1;
  const bump = (n: number) => { level = Math.max(level, n); };
  const walk = (v: Obj) => {
    if (given(v, 'defaultSort') || given(v, 'open')) bump(4);
    if (given(v, 'bulk')) bump(4);
    if (given(v, 'join')) bump(19);
    if (given(v, 'expand')) bump(27);
    if (Array.isArray(v.blocks)) {
      for (const b of v.blocks) if (isObj(b)) bump(blockLevel(b, widgetDefault));
    }
    if (isObj(v.row)) {
      if (given(v.row, 'inline') || given(v.row, 'subtitleHideBelow')) bump(3);
      if (given(v.row, 'icon') || given(v.row, 'link')) bump(30);
      // Level 36: a small picture in a row, taken from one of the package's own download actions.
      if (given(v.row, 'image')) bump(36);
    }
    if (Array.isArray(v.columns)) for (const c of v.columns) if (isObj(c)) {
      if (given(c, 'sort')) bump(4);
      if (given(c, 'tones')) bump(19);
      if (given(c, 'image')) bump(36);
    }
    if (Array.isArray(v.fields)) for (const f of v.fields) if (isObj(f)) { if (given(f, 'hideBelowHeight')) bump(25); if (given(f, 'trend')) bump(7); if (v.format === 'rate' || f.format === 'rate') bump(10); }
    if (v.gauge && isObj(v.gauge)) { bump(7); if (given(v.gauge, 'format')) bump(10); }
  };
  walk(view);
  return level;
}

/** The level one widget of a manifest asks for. */
function widgetLevel(w: Obj): number {
  let level = 1;
  const bump = (n: number) => { level = Math.max(level, n); };
  const spec = isObj(w.spec) ? w.spec : null;
  if (!spec) return level;
  if (spec.version === 2) bump(2);
  if (isObj(spec.data) && given(spec.data, 'when')) bump(20);
  if (isObj(spec.state) && given(spec.state, 'when')) bump(20);
  if (given(spec, 'scripts') || given(spec, 'state') || given(spec, 'lookups') || given(spec, 'schedules') || given(spec, 'screens') || given(spec, 'datasets') || given(spec, 'menu') || given(spec, 'resources')) bump(2);
  if (given(spec, 'schedules')) bump(5);
  if (given(spec, 'credentials')) bump(12);
  if (given(spec, 'reachability')) bump(15);
  if (given(w, 'min_sizes')) bump(17);
  if (Array.isArray(spec.actions) && spec.actions.length > 40) bump(6);
  if (isObj(spec.stacks)) {
    const st = spec.stacks;
    if (given(st, 'retag') || given(st, 'deployLater') || given(st, 'deployPrivilegedLater') || given(st, 'setup')) bump(3);
  }
  if (given(spec, 'setup')) bump(3);
  if (given(spec, 'density')) bump(8);

  const widgetDefault = size(w.default_size);
  const specLooks = isObj(spec.looks) ? spec.looks : null;
  if (specLooks) {
    bump(7);
    for (const o of Array.isArray(specLooks.options) ? specLooks.options : []) {
      if (!isObj(o)) continue;
      const min = size(o.min_size);
      const dflt = size(o.default_size);
      if (given(o, 'min_sizes')) bump(17);
      if (min || dflt) bump(11);
      // Level 13 lets a look ask for more room than the widget's own default size.
      if (widgetDefault && ((min && (min.w > widgetDefault.w || min.h > widgetDefault.h)) || (dflt && (dflt.w > widgetDefault.w || dflt.h > widgetDefault.h)))) bump(13);
    }
  }

  for (const a of Array.isArray(spec.actions) ? spec.actions : []) {
    if (!isObj(a)) continue;
    if (isObj(a.target) && given(a.target, 'byKind')) bump(9);
    if (given(a, 'invalidates')) bump(19);
    // Level 21: a display action runs a package script that prints a remote display endpoint. A snapshot provider
    // (level 22) also names the screenshot and input scripts.
    if (a.kind === 'display') {
      bump(21);
      if (isObj(a.display) && (a.display.type === 'snapshot' || given(a.display, 'screenshot') || given(a.display, 'input'))) bump(22);
    }
    if (a.stores === 'config' || given(a, 'configMap')) bump(20);
    if (Array.isArray(a.variants)) for (const v of a.variants) if (isObj(v) && given(v, 'before')) bump(9);
    if (isObj(a.params)) for (const p of Object.values(a.params)) {
      if (isObj(p) && (p.type === 'text' || given(p, 'maxLines') || given(p, 'linePattern'))) bump(2);
      if (isObj(p) && p.format === 'rate') bump(10);
      if (isObj(p) && given(p, 'hash')) bump(23);
    }
    // Level 36: a stream action whose script parameters come from the widget's own settings.
    if (isObj(a.stream) && given(a.stream, 'args')) bump(36);
  }
  for (const ds of isObj(spec.datasets) ? Object.values(spec.datasets) : []) {
    if (isObj(ds) && isObj(ds.target) && given(ds.target, 'byKind')) bump(9);
    // Level 29: a dataset fills a script parameter from the widget's stored settings.
    if (isObj(ds) && isObj(ds.args) && Object.keys(ds.args).length) bump(29);
    // Level 36: a dataset argument the caller may no longer send.
    if (isObj(ds) && given(ds, 'lockedArgs')) bump(36);
    if (isObj(ds) && isObj(ds.params)) for (const p of Object.values(ds.params)) if (isObj(p) && p.format === 'rate') bump(10);
  }
  for (const s of isObj(spec.scripts) ? Object.values(spec.scripts) : []) {
    if (isObj(s) && given(s, 'include')) bump(19);
    if (isObj(s) && isObj(s.params)) for (const p of Object.values(s.params)) {
      if (isObj(p) && (p.type === 'text' || given(p, 'maxLines') || given(p, 'linePattern'))) bump(2);
      if (isObj(p) && p.format === 'rate') bump(10);
      if (isObj(p) && given(p, 'hash')) bump(23);
    }
  }

  // Level 35: the busy guard a disruptive action (or a restart) asks before it runs.
  if (isObj(spec.guard)) bump(35);
  // Level 36: the camera the widget offers.
  if (isObj(spec.camera)) bump(36);

  // Metrics read by a dotted key (`{data.metrics.cpu.usage}`) are level 10; a metric declared with a dotted name is not.
  const templates = JSON.stringify(spec.view ?? {});
  if (/\{metrics\.[a-z0-9_]+\.[a-z0-9_.]+\}/i.test(templates)) bump(10);

  if (isObj(spec.view)) bump(viewLevel(spec.view, widgetDefault));
  for (const sc of isObj(spec.screens) ? Object.values(spec.screens) : []) {
    if (!isObj(sc)) continue;
    if (isObj(sc.view)) bump(viewLevel(sc.view, widgetDefault));
    if (isObj(sc.layout)) bump(viewLevel(sc.layout, widgetDefault));
    if (Array.isArray(sc.blocks)) for (const b of sc.blocks) if (isObj(b)) bump(blockLevel(b, widgetDefault));
  }
  return level;
}

function manifestLevel(raw: Obj): number {
  let level = 1;
  for (const w of Array.isArray(raw.widgets) ? raw.widgets : []) {
    if (isObj(w)) level = Math.max(level, widgetLevel(w));
  }
  if (given(raw, 'credentials')) level = Math.max(level, 12);
  // Level 31: a permission no access level holds needs an explicit grant.
  if (Array.isArray(raw.permissions) && raw.permissions.some(p => isObj(p) && p.defaultLevel === 'explicit')) level = Math.max(level, 31);
  return level;
}

/** What the data script prints: the fields the widget shapes, all optional because an idle printer has few of them. */
interface Temperature { name: string; label: string; temp?: number; target?: number; targetLabel?: string }
interface Reading {
  available?: boolean;
  notice?: string;
  state?: string;
  stateLabel?: string;
  tone?: string;
  klipperState?: string;
  message?: string;
  filename?: string;
  progressPct?: number;
  elapsedSec?: number;
  remainingSec?: number;
  remainingLabel?: string;
  layer?: number;
  layers?: number;
  extruders?: Temperature[];
  nozzle?: Temperature;
  bed?: Temperature;
  heaters?: Temperature[];
  sensors?: { name: string; label: string; temp?: number }[];
  filament?: { name: string; label: string; detected?: boolean; enabled?: boolean }[];
  fanPct?: number;
  klipperVersion?: string;
  moonrakerVersion?: string;
  memAvailMb?: number;
  load?: number;
  diskFreeBytes?: number;
  diskUsedPct?: number;
  flags?: { printing?: number; paused?: number; failed?: number; ready?: number; filamentOut?: number };
  /** The camera block's own settings: the summary dataset only (one request, never on a status poll). */
  camera?: { configured: boolean; name?: string; rotation?: number; flipHorizontal?: boolean; flipVertical?: boolean };
}

/** An answer a test forces instead of the one the fake printer would give: a status code, a redirect, an oversized body. */
interface Answer { status?: number; location?: string; big?: boolean; raw?: string }
type Endpoint = '/server/info' | '/printer/info' | '/printer/objects/list' | '/printer/objects/query'
  | '/server/files/metadata' | '/server/files/directory' | '/server/files/list' | '/server/history/list';

/**
 * A printer as Moonraker reports it. The fake builds every answer from this in Moonraker's own shape: every answer is
 * wrapped in `{"result": ...}` (the directory's `disk_usage` sits beside it), `/printer/objects/query` returns only the
 * objects named in the query and refuses one this printer does not have, and `/printer/info` carries Klipper's real
 * fields. A fake that is easier than the real thing hides bugs in the script instead of finding them.
 */
/**
 * The printer's own state, which a start, pause, resume, cancel or emergency stop changes: the fake behaves like
 * Moonraker, so a script that sends the wrong request, at the wrong moment, or twice, fails here.
 */
interface Live {
  printState: string;
  filename: string;
  progress: number;
  /** Klipper's `idle_timeout.state`: "Printing" while a macro, a calibration or a manual move runs. */
  idle: string;
  /** Klipper's own state (`webhooks.state`, `/printer/info`): ready, startup, shutdown, error. */
  klippy: string;
  connected: boolean;
  /** Every G-code script the printer was asked to run, verbatim. */
  gcode: string[];
  /** The files under gcodes, in Moonraker's own entry shape. */
  files: Obj[];
  history: Obj[];
  /** The targets the printer now holds, by heater name (`extruder`, `heater_bed`, `chamber`). */
  targets: Record<string, number>;
  /** Endpoints this printer refuses, by name, with Moonraker's own message. */
  refuse: Partial<Record<string, { status: number; message: string }>>;
  /** Endpoints that never answer, for the "sent, but not confirmed" path. */
  hang: string[];
  /** `/printer/objects/query` answers Klipper's `configfile` object from here. */
  config: Obj;
  /** More objects this printer reports (a `heater_generic` chamber, a filament sensor), beside the standard ones. */
  extra: Obj;
}

interface World {
  server?: Obj;
  info?: Obj;
  objects?: string[];
  status?: Obj;
  metadata?: Obj;
  disk?: Obj;
  /** Answers a test forces, by path. */
  over?: Partial<Record<Endpoint, Answer>>;
  /** The webcams Moonraker reports (`/server/webcams/list`). */
  webcams?: Obj[];
  /** Milliseconds before every answer, for the time-limit test. */
  delayMs?: number;
  /** The live printer (created from the defaults when a test does not need to steer it). */
  live?: Partial<Live>;
  /** The files a world without a live printer answers with, and its history. */
  liveFiles?: Obj[];
  liveHistory?: Obj[];
}

interface Req { method: string; path: string }

interface Fake { url: string; requests: Req[]; close: () => Promise<void> }

const ALLOWED_PATHS = [
  '/server/info', '/printer/info', '/printer/objects/list', '/printer/objects/query',
  '/server/files/metadata', '/server/files/directory', '/server/webcams/list',
];

const DEFAULT_OBJECTS = ['webhooks', 'print_stats', 'idle_timeout', 'virtual_sdcard', 'display_status', 'extruder',
  'heater_bed', 'fan', 'system_stats', 'toolhead', 'gcode_move', 'configfile'];

/** Klipper's own configuration for the heaters a test may set a temperature on. */
const CONFIG_SETTINGS = {
  extruder: { max_temp: 300, min_temp: 0, nozzle_diameter: 0.4 },
  'extruder1': { max_temp: 285, min_temp: 0, nozzle_diameter: 0.4 },
  heater_bed: { max_temp: 120, min_temp: 0 },
  'heater_generic chamber': { max_temp: 70, min_temp: 0 },
};

function serverInfo(over: Obj = {}): Obj {
  return { klippy_connected: true, klippy_state: 'ready', moonraker_version: 'v0.10.0-42', components: ['file_manager', 'history'], ...over };
}

/** `/printer/info` as a real Klipper reports it: `software_version` is the version, there is no `klippy_version`. */
function printerInfo(over: Obj = {}): Obj {
  return {
    state: 'ready',
    state_message: 'Printer is ready',
    hostname: 'printer',
    klipper_path: '/home/pi/klipper',
    python_path: '/home/pi/klippy-env/bin/python',
    process_id: 1421,
    user_id: 1000,
    group_id: 1000,
    log_file: '/home/pi/printer_data/logs/klippy.log',
    config_file: '/home/pi/printer_data/config/printer.cfg',
    software_version: 'v0.13.0-311-g6c2d0c0b',
    cpu_info: 'ARMv7 Processor rev 4 (v7l)',
    ...over,
  };
}

/** The status dict of an object this printer reports, with the live printer's own print state and targets. */
function liveStatus(live: Live): Obj {
  const active = live.printState === 'printing' || live.printState === 'paused';
  return {
    webhooks: { state: live.klippy, state_message: live.klippy === 'ready' ? 'Printer is ready' : 'Klipper reports a shutdown' },
    print_stats: {
      filename: live.filename, total_duration: 1200.5, print_duration: 600, filament_used: 1234.5,
      state: live.printState, message: '', info: { total_layer: null, current_layer: null },
    },
    idle_timeout: { state: live.idle, printing_time: 0 },
    virtual_sdcard: { path: live.filename, progress: live.progress, is_active: active, file_position: 420, file_size: 1000 },
    display_status: { progress: live.progress, message: null },
    extruder: { temperature: 210.4, target: live.targets.extruder ?? 0, power: 0.4 },
    heater_bed: { temperature: 60.2, target: live.targets.heater_bed ?? 0, power: 0.3 },
    fan: { speed: 0.75, rpm: null },
    system_stats: { sysload: 0.42, cputime: 1.2, memavail: 524288, memtotal: 1048576 },
    configfile: { settings: live.config, save_config_pending: false },
    ...live.extra,
  };
}

/** The printer a test starts from when it does not steer one: printing benchy.gcode at 42 %. */
const PRINTING_LIVE: Live = {
  printState: 'printing', filename: 'benchy.gcode', progress: 0.42, idle: 'Idle', klippy: 'ready', connected: true,
  gcode: [], files: [], history: [], targets: { extruder: 210, heater_bed: 60 }, refuse: {}, hang: [],
  config: CONFIG_SETTINGS, extra: {},
};

/** The status dict of a printer printing benchy.gcode at 42 %. */
function printingStatus(over: Obj = {}): Obj {
  const status = liveStatus(PRINTING_LIVE);
  (status.print_stats as Obj) = { ...(status.print_stats as Obj), ...over };
  return status;
}

/** The status dict this world answers a query from: the live printer when a test steers one, else its fixed status. */
function statusOf(world: World): Obj {
  return world.live ? liveStatus(liveOf(world)) : (world.status ?? printingStatus());
}

/** The files under gcodes: the live printer's own list, or the two files every fake starts with. */
const DEFAULT_FILES = () => [fileEntry('benchy.gcode'),
  fileEntry('parts/bracket.gcode', { estimated_time: 900, filament_weight_total: 8 })];

/** The print history every fake starts with. */
const DEFAULT_HISTORY = () => [
  { job_id: '1', filename: 'benchy.gcode', status: 'completed', start_time: 1700000000, end_time: 1700003600,
    print_duration: 3600, total_duration: 3700, filament_used: 4200 },
  { job_id: '2', filename: 'parts/bracket.gcode', status: 'cancelled', start_time: 1699000000, end_time: 1699000600,
    print_duration: 600, total_duration: 620, filament_used: 800 },
];

/** The files under gcodes this world holds, as the fake's own model: a path, and the metadata beside it. */
function filesOf(world: World): Obj[] {
  return world.live ? liveOf(world).files : (world.liveFiles ?? (world.liveFiles = DEFAULT_FILES()));
}

/**
 * `/server/files/list`: a path, its size, its time and its permissions. A real Moonraker ignores `extended` here and
 * never answers with metadata (checked against two of them), which is why the widget reads the directory endpoint.
 */
function plainListOf(world: World): Obj[] {
  return filesOf(world).map(file => ({
    path: file.path, modified: file.modified, size: file.size, permissions: file.permissions ?? 'rw',
  }));
}

/**
 * `/server/files/directory?path=<folder>`: the files of one folder, named without it (`filename`, never `path`), and
 * the folders below it. `extended` adds the slicer's metadata beside the file.
 */
function directoryOf(world: World, folder: string, extended: boolean): Obj {
  const prefix = folder ? `${folder}/` : '';
  const dirs = new Map<string, Obj>();
  const files: Obj[] = [];
  for (const raw of filesOf(world)) {
    const path = String(raw.path ?? '');
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      const name = rest.slice(0, slash);
      if (!dirs.has(name)) dirs.set(name, { dirname: name, modified: 1700000000, size: 0, permissions: 'rw' });
      continue;
    }
    const entry: Obj = { filename: rest, modified: raw.modified, size: raw.size, permissions: raw.permissions ?? 'rw' };
    if (extended) {
      for (const [key, value] of Object.entries(raw)) {
        if (key === 'path' || key === 'modified' || key === 'size' || key === 'permissions') continue;
        entry[key] = value;
      }
    }
    files.push(entry);
  }
  return { dirs: [...dirs.values()], files };
}

/** The print history this world answers with. */
function historyOf(world: World): Obj[] {
  if (!world.live) return world.liveHistory ?? (world.liveHistory = DEFAULT_HISTORY());
  return liveOf(world).history;
}

/** A write changed the print state: the live printer and the fixed status both follow it. */
function setPrintState(world: World, state: string, filename?: string): void {
  const live = liveOf(world);
  live.printState = state;
  if (filename !== undefined) live.filename = filename;
  const stats = world.status?.print_stats as Obj | undefined;
  if (stats) {
    stats.state = state;
    if (filename !== undefined) stats.filename = filename;
  }
}

/** A write set one heater's target: the live printer and the fixed status both follow it. */
function setTarget(world: World, heater: string, target: number): void {
  liveOf(world).targets[heater] = target;
  const object = world.status?.[heater] as Obj | undefined;
  if (object) object.target = target;
}

function metadataAnswer(over: Obj = {}): Obj {
  return { filename: 'benchy.gcode', estimated_time: 3600, layer_count: 120, layer_height: 0.2, object_height: 24, ...over };
}

/** One webcam as Moonraker reports it: the addresses are relative, so they belong to the printer's own web server. */
function webcam(over: Obj = {}): Obj {
  return {
    name: 'webcam', location: 'printer', service: 'mjpegstreamer', enabled: true,
    stream_url: '/webcam/?action=stream', snapshot_url: '/webcam/?action=snapshot',
    flip_horizontal: false, flip_vertical: false, rotation: 0, aspect_ratio: '4:3', target_fps: 15, uid: 'webcam-1',
    ...over,
  };
}

const DISK_USAGE = { used: 41e9, free: 59e9, total: 100e9 };

/** A file entry as Moonraker lists it: the extended fields sit beside the file's own. */
function fileEntry(name: string, over: Obj = {}): Obj {
  return {
    path: name, modified: 1700000000, size: 1048576, permissions: 'rw',
    slicer: 'PrusaSlicer', slicer_version: '2.7.1', estimated_time: 3600, filament_weight_total: 42.5,
    layer_height: 0.2, last_printed: 1700000500,
    ...over,
  };
}

/** The live printer of a world: what a test set, over the defaults of an idle printer with two files. */
function liveOf(world: World): Live {
  const base: Live = {
    printState: 'standby', filename: '', progress: 0, idle: 'Idle', klippy: 'ready', connected: true, gcode: [],
    files: DEFAULT_FILES(),
    history: DEFAULT_HISTORY(),
    targets: { extruder: 0, heater_bed: 0 }, refuse: {}, hang: [], config: CONFIG_SETTINGS, extra: {},
  };
  if (!world.live) {
    world.live = base;
    return base;
  }
  // Materialised once, so that what a write changes stays changed for the next request.
  const live = { ...base, ...world.live } as Live;
  world.live = live;
  return live;
}

/** A Moonraker that answers like an idle printer, with what a test wants changed. */
function world(options: World = {}): World {
  return {
    server: serverInfo(options.server),
    info: printerInfo(options.info),
    objects: options.objects ?? DEFAULT_OBJECTS,
    status: options.status ?? printingStatus(),
    metadata: options.metadata ?? metadataAnswer(),
    disk: options.disk ?? DISK_USAGE,
    over: options.over,
    delayMs: options.delayMs,
    live: options.live,
  };
}

const GCODE_RE = /^SET_HEATER_TEMPERATURE HEATER=([A-Za-z0-9_][A-Za-z0-9_.\- ]{0,39}) TARGET=([0-9]+(?:\.[0-9]+)?)$/;

/** What the fake printer does with one write, in Moonraker's shape: a status code and the body of its answer. */
function writeAnswer(world: World, url: URL, method: string): { status: number; body: Obj } {
  const live = liveOf(world);
  const name = url.pathname;
  if (method === 'DELETE') {
    if (!name.startsWith('/server/files/gcodes/')) return { status: 404, body: { error: { code: 404, message: 'Not found' } } };
    const target = decodeURIComponent(name.slice('/server/files/gcodes/'.length));
    const index = filesOf(world).findIndex(file => file.path === target);
    if (index < 0) return { status: 404, body: { error: { code: 404, message: 'File not found' } } };
    const [item] = filesOf(world).splice(index, 1);
    return { status: 200, body: { result: { item, action: 'delete_file' } } };
  }
  const refused = live.refuse[name];
  if (refused) return { status: refused.status, body: { error: { code: refused.status, message: refused.message } } };
  switch (name) {
    case '/printer/print/start': {
      const file = url.searchParams.get('filename') ?? '';
      // A failed print (`error`) is over: Klipper's own SDCARD_PRINT_FILE starts a new one from it.
      if (!['standby', 'complete', 'cancelled', 'error'].includes(live.printState)) {
        return { status: 400, body: { error: { code: 400, message: 'Printer is not ready' } } };
      }
      if (!filesOf(world).some(entry => entry.path === file)) {
        return { status: 404, body: { error: { code: 404, message: 'File not found' } } };
      }
      setPrintState(world, 'printing', file);
      live.progress = 0;
      return { status: 200, body: { result: { filename: file } } };
    }
    case '/printer/print/pause':
      if (live.printState !== 'printing') return { status: 400, body: { error: { code: 400, message: 'Not printing' } } };
      setPrintState(world, 'paused');
      return { status: 200, body: { result: { state: 'paused' } } };
    case '/printer/print/resume':
      if (live.printState !== 'paused') return { status: 400, body: { error: { code: 400, message: 'Not paused' } } };
      setPrintState(world, 'printing');
      return { status: 200, body: { result: { state: 'printing' } } };
    case '/printer/print/cancel':
      if (!['printing', 'paused'].includes(live.printState)) {
        return { status: 400, body: { error: { code: 400, message: 'No print in progress' } } };
      }
      setPrintState(world, 'cancelled');
      return { status: 200, body: { result: { state: 'cancelled' } } };
    case '/printer/emergency_stop':
      // Moonraker sends Klipper's M112: the printer shuts the MCU down and the print is over.
      live.klippy = 'shutdown';
      setPrintState(world, 'error');
      return { status: 200, body: { result: 'ok' } };
    case '/printer/firmware_restart':
      live.klippy = 'ready';
      return { status: 200, body: { result: 'ok' } };
    case '/printer/gcode/script': {
      const script = url.searchParams.get('script') ?? '';
      live.gcode.push(script);
      const match = GCODE_RE.exec(script);
      if (!match) return { status: 400, body: { error: { code: 400, message: 'Malformed command' } } };
      const heater = match[1];
      const object = heater === 'heater_bed' ? 'heater_bed' : heater;
      if (!(world.objects ?? DEFAULT_OBJECTS).includes(object) && !(object in live.config)) {
        return { status: 400, body: { error: { code: 400, message: `Unknown heater: ${heater}` } } };
      }
      setTarget(world, object, Number(match[2]));
      return { status: 200, body: { result: 'ok' } };
    }
    default:
      return { status: 404, body: { error: { code: 404, message: 'Not found' } } };
  }
}

/** What the fake printer answers a read, in Moonraker's shape: the status code and the body of a normal answer. */
function plainAnswer(world: World, url: URL): { status: number; body: Obj } {
  const live = world.live ? liveOf(world) : null;
  if (live && !live.connected) {
    // A Klipper that is not connected: `/printer/info` refuses with the 503 a real Moonraker sends.
    if (url.pathname !== '/server/info') {
      return { status: 503, body: { error: { code: 503, message: 'Klipper is not connected' } } };
    }
  }
  switch (url.pathname) {
    case '/server/info':
      return { status: 200, body: { result: serverInfo({ ...(world.server ?? {}), ...(live ? {
        klippy_connected: live.connected, klippy_state: live.connected ? live.klippy : 'disconnected' } : {}) }) } };
    case '/printer/info':
      return { status: 200, body: { result: printerInfo({ ...(world.info ?? {}), ...(live ? { state: live.klippy } : {}) }) } };
    case '/printer/objects/list':
      return { status: 200, body: { result: { objects: world.objects ?? DEFAULT_OBJECTS } } };
    case '/printer/objects/query': {
      const source = statusOf(world);
      const status: Obj = {};
      for (const [name, fields] of url.searchParams.entries()) {
        if (!(world.objects ?? DEFAULT_OBJECTS).includes(name)) {
          // A real Moonraker refuses the whole query when it names an object this printer does not have.
          return { status: 400, body: { error: { code: 400, message: `Unknown object: ${name}` } } };
        }
        const props = source[name];
        // A `null` in the status is an object Klipper did not report, so the answer leaves it out.
        if (props === null) continue;
        const wanted = fields ? fields.split(',') : null;
        const value = (props ?? {}) as Obj;
        status[name] = wanted ? Object.fromEntries(wanted.filter(k => k in value).map(k => [k, value[k]])) : value;
      }
      return { status: 200, body: { result: { status, eventtime: 1234.5 } } };
    }
    case '/server/files/metadata':
      return { status: 200, body: { result: world.metadata ?? metadataAnswer() } };
    case '/server/files/list':
      return { status: 200, body: { result: plainListOf(world) } };
    case '/server/files/directory': {
      // `path=gcodes`, `path=gcodes/parts` ...: the folder below the gcodes root.
      const folder = (url.searchParams.get('path') ?? '').replace(/^\/?gcodes\/?/, '');
      if (folder.split('/').includes('..')) {
        return { status: 400, body: { error: { code: 400, message: 'Invalid path' } } };
      }
      return {
        status: 200,
        body: { result: { ...directoryOf(world, folder, url.searchParams.get('extended') === 'true'),
          disk_usage: world.disk ?? DISK_USAGE } },
      };
    }
    case '/server/webcams/list':
      return { status: 200, body: { result: { webcams: world.webcams ?? [webcam()] } } };
    case '/server/history/list':
      return { status: 200, body: { result: { count: historyOf(world).length, jobs: historyOf(world) } } };
    default:
      return { status: 404, body: { error: { code: 404, message: 'Not found' } } };
  }
}

/** A fake Moonraker: a node HTTP server that records every request, acts on the printer it was given and answers. */
async function startFake(world: World): Promise<Fake> {
  const requests: Req[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ method: req.method ?? '', path: req.url ?? '' });
    const method = req.method ?? '';
    if ((world.live?.hang ?? []).includes(url.pathname)) return; // never answers, so the script's budget decides
    const forced = world.over?.[url.pathname as Endpoint];
    const answer = forced
      ? { status: forced.status ?? 500, body: { error: { code: forced.status ?? 500, message: 'refused' } } as Obj }
      : method === 'GET' ? plainAnswer(world, url) : writeAnswer(world, url, method);
    const send = () => {
      try {
        if (forced?.big) {
          // 1.1 MB of JSON: more than the script reads.
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(`{"result":{"objects":[${'"padding",'.repeat(120000)}"x"]}}`);
          return;
        }
        res.writeHead(answer.status, {
          'Content-Type': 'application/json',
          ...(forced?.location ? { Location: forced.location } : {}),
        });
        res.end(forced?.raw ?? JSON.stringify(answer.body));
      } catch {
        // The script stopped reading (a timeout test): the answer goes nowhere.
      }
    };
    const delay = world.delayMs ?? 0;
    if (delay > 0) setTimeout(send, delay);
    else send();
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

interface Run { code: number | null; stdout: string; stderr: string }

/** Run a package script as Bosun does: the composed text on stdin of `sh -c`, the parameters in the environment. */
function runScript(id: string, params: Record<string, string>, env: Record<string, string> = {}): Promise<Run> {
  const invocation = buildScriptInvocation('linux', composed(id), params, { account: 'shell' });
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', invocation.command], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(invocation.stdin ?? '');
  });
}

const fakes: Fake[] = [];
afterEach(async () => {
  while (fakes.length) await fakes.pop()!.close();
});

/** Run the data script against one fake Moonraker and return its answer with the requests the fake saw. */
async function collect(one: World, options: { mode?: 'status' | 'summary'; env?: Record<string, string> } = {}) {
  const fake = await startFake(one);
  fakes.push(fake);
  const run = await runScript(options.mode ?? 'status', { moonraker_url: fake.url }, options.env);
  expect(run.code, run.stderr).toBe(0);
  return { data: JSON.parse(run.stdout) as Reading, requests: fake.requests, stderr: run.stderr };
}

/** Every request the script made is a GET of one of the fixed paths below the configured address. */
function expectAllowed(requests: Req[], max = 6) {
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.length).toBeLessThanOrEqual(max);
  for (const request of requests) {
    expect(request.method).toBe('GET');
    const pathname = new URL(request.path, 'http://127.0.0.1').pathname;
    expect(ALLOWED_PATHS, request.path).toContain(pathname);
  }
}

describe('the Klipper package', () => {
  const manifest = validateManifest(raw);
  const widget = raw.widgets[0];

  it('is a valid package at widget API level 36, the lowest level its keys need', () => {
    expect(manifest.ok, manifest.ok ? '' : manifest.error).toBe(true);
    if (!manifest.ok) return;
    expect(manifest.value.id).toBe('klipper');
    expect(manifest.value.name).toBe('Klipper printer');
    expect(manifest.value.version).toBe('1.5.0');
    expect(manifest.value.requires?.api).toBe(36);
    expect(manifest.value.requires?.api).toBeLessThanOrEqual(WIDGET_API_LEVEL);
    // 36 is the level of the camera (`spec.camera`, the `camera` block), of the `columns` and `upload` blocks and of
    // `lockedArgs`; the rest of the spec (`spec.guard` at 35, `datasets.<id>.args` at 29, layout blocks, looks, an
    // included fragment) stays below it.
    for (const dataset of Object.values(widget.spec.datasets as Record<string, { args?: Obj }>)) {
      expect(dataset.args).toEqual({ moonraker_url: 'config.moonraker_url' });
    }
  });

  it('declares exactly the API level its keys need: 36, the level of its camera', () => {
    expect(manifestLevel(raw)).toBe(36);
    expect(raw.requires).toEqual({ api: 36 });
  });

  it('offers a read-only busy guard that takes the printer from its own settings', () => {
    const guard = widget.spec.guard as { script: string; args?: Obj; timeoutSec?: number };
    expect(guard.script).toBe('guard');
    expect(guard.args).toEqual({ moonraker_url: 'config.moonraker_url', title: 'config.title' });
    expect(guard.timeoutSec).toBe(12);
    // The guard is asked with no caller input, so every parameter it takes comes from `args` or has a default.
    const script = (widget.spec.scripts as Record<string, { params?: Obj; as?: string }>).guard;
    expect(script.as).toBe('shell');
    for (const name of Object.keys(script.params ?? {})) expect(guard.args, name).toHaveProperty(name);
    expect((script.params?.title as Obj).default).toBe('Klipper printer');
  });

  it('ships every script and fragment it names', () => {
    if (!manifest.ok) return;
    const files = validateFiles(filesIn(pkg));
    expect(files.ok, files.ok ? '' : files.error).toBe(true);
    if (!files.ok) return;
    const scripts = validateScriptFiles(manifest.value, files.value);
    expect(scripts.ok, scripts.ok ? '' : scripts.error).toBe(true);
    expect(Object.keys(files.value).sort()).toEqual([
      'README.md', 'scripts/camera_frames.sh', 'scripts/check_updates.sh', 'scripts/command.sh',
      'scripts/delete_file.sh', 'scripts/download_file.sh', 'scripts/files.sh', 'scripts/guard.sh',
      'scripts/history.sh', 'scripts/lib/moonraker-camera.sh', 'scripts/lib/moonraker-control.sh',
      'scripts/lib/moonraker-files.sh', 'scripts/lib/moonraker-update.sh', 'scripts/lib/moonraker.sh',
      'scripts/preheat.sh', 'scripts/rollback_component.sh', 'scripts/start.sh', 'scripts/status.sh',
      'scripts/summary.sh', 'scripts/temperature.sh', 'scripts/thumbnail.sh', 'scripts/update_component.sh',
      'scripts/updates.sh', 'scripts/upload_file.sh',
    ]);
  });

  it('is offered on Linux (and Unraid, which extends it) and never on Windows or FreeBSD', () => {
    if (!manifest.ok) return;
    const validated = manifest.value.widgets[0];
    expect(validated.supports).toEqual(['linux']);
    const definition = { type: validated.type, supports: validated.supports } as WidgetDefinition;
    expect(supportsPlatform(definition, 'linux')).toBe(true);
    expect(supportsPlatform(definition, 'unraid')).toBe(true);
    expect(supportsPlatform(definition, 'windows')).toBe(false);
    expect(supportsPlatform(definition, 'freebsd')).toBe(false);
  });

  it('declares the viewer permission and one admin permission per kind of change, all limited to a server', () => {
    if (!manifest.ok) return;
    expect(manifest.value.permissions.map(p => p.id)).toEqual([
      'klipper.view', 'klipper.start', 'klipper.pause', 'klipper.cancel', 'klipper.temperature', 'klipper.files',
      'klipper.update', 'klipper.estop', 'klipper.admin', 'klipper.camera',
    ]);
    const reads = manifest.value.permissions.filter(p => p.id === 'klipper.view' || p.id === 'klipper.camera');
    expect(reads.map(p => p.id)).toEqual(['klipper.view', 'klipper.camera']);
    const rest = manifest.value.permissions.filter(p => !reads.includes(p));
    for (const read of reads) {
      expect(read.defaultLevel, read.id).toBe('viewer');
      expect(read.risk, read.id).toBe('low');
      expect(read.scope, read.id).toBe('server');
    }
    // Everything that changes the printer is admin by default: an administrator may still grant it to a user or a key.
    for (const permission of rest) {
      expect(permission.defaultLevel, permission.id).toBe('admin');
      expect(permission.scope, permission.id).toBe('server');
      expect(['medium', 'high'], permission.id).toContain(permission.risk);
    }
    // The emergency stop is implied by every permission that can move the printer, and taken by none of them.
    const implied = rest.filter(p => (p.implies ?? []).includes('klipper.estop')).map(p => p.id);
    expect(implied).toEqual(['klipper.start', 'klipper.pause', 'klipper.cancel', 'klipper.temperature']);
    const estop = manifest.value.permissions.find(p => p.id === 'klipper.estop')!;
    expect(estop.implies ?? []).toEqual([]);
    // The data, the summary, the files and the history are readable with the viewer permission alone.
    expect(manifest.value.widgets[0].spec?.data.permission).toBe('klipper.view');
    const datasets = manifest.value.widgets[0].spec?.datasets ?? {};
    for (const id of ['summary', 'files', 'history']) expect(datasets[id], id).toMatchObject({ permission: 'klipper.view' });
  });

  it('gives every action exactly the permission of what it does', () => {
    const actions = (widget.spec.actions ?? []) as { id: string; permission?: string; kind?: string }[];
    const expected: Record<string, string> = {
      files_open: 'klipper.view', control_open: 'klipper.view', updates_open: 'klipper.view',
      start: 'klipper.start', pause: 'klipper.pause',
      resume: 'klipper.pause', cancel: 'klipper.cancel', emergency_stop: 'klipper.estop',
      firmware_restart: 'klipper.update', set_temperature: 'klipper.temperature', preheat: 'klipper.temperature',
      heaters_off: 'klipper.temperature', delete_file: 'klipper.files', upload_file: 'klipper.files',
      download_file: 'klipper.view', thumbnail: 'klipper.view',
      check_updates: 'klipper.update',
      update_component: 'klipper.update', update_firmware_risk: 'klipper.update',
      rollback_component: 'klipper.update',
    };
    expect(actions.map(a => a.id).sort()).toEqual(Object.keys(expected).sort());
    for (const action of actions) expect(action.permission, action.id).toBe(expected[action.id]);
    // No action is a command action (nothing runs a shell command of a caller) and none takes free text.
    for (const action of actions) {
      expect(action.kind, action.id).not.toBe('command');
      const params = ((action as unknown as { params?: Record<string, { type?: string }> }).params) ?? {};
      for (const [name, spec] of Object.entries(params)) {
        expect(spec.type, `${action.id}.${name}`).not.toBe('text');
      }
    }
  });

  it('runs every script as the shell account, with a Linux script only', () => {
    const scripts = widget.spec.scripts as Record<string, { as?: string; files?: Record<string, string>; params?: Obj }>;
    expect(Object.keys(scripts).sort()).toEqual([
      'camera_frames', 'check_updates', 'command', 'delete_file', 'download_file', 'files', 'guard', 'history',
      'preheat', 'rollback_component', 'start', 'status', 'summary', 'temperature', 'thumbnail', 'update_component',
      'updates', 'upload_file',
    ]);
    for (const [id, script] of Object.entries(scripts)) {
      expect(script.as, id).toBe('shell');
      expect(Object.keys(script.files ?? {}), id).toEqual(['linux']);
      expect(script.files!.linux.endsWith('.sh'), id).toBe(true);
    }
    expect(widget.spec.data.as).toBe('shell');
    // Every script that can change the printer includes the control program after the shared core, and the read-only
    // ones include the core alone or the fragment of what they read (the camera, the files). The update scripts add
    // their own fragment: the dataset reads with it, the three actions also gate on the control setting and write with it.
    const writes = ['command', 'delete_file', 'preheat', 'start', 'temperature', 'check_updates', 'update_component',
      'rollback_component'];
    const updaters = ['updates', 'check_updates', 'update_component', 'rollback_component'];
    const files = ['download_file', 'thumbnail', 'upload_file'];
    for (const [id, script] of Object.entries(scripts)) {
      const full = ((script as unknown as { include: Record<string, string[]> }).include).linux;
      const include = updaters.includes(id) ? full.slice(0, -1) : full;
      // A stream's program travels on the command line on a POSIX host, so those bring their own small fragment alone.
      if (id !== 'camera_frames' && !files.includes(id)) expect(include[0], id).toBe('scripts/lib/moonraker.sh');
      if (updaters.includes(id)) expect(full[full.length - 1], id).toBe('scripts/lib/moonraker-update.sh');
      if (writes.includes(id)) expect(include, id).toEqual(['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-control.sh']);
      else if (id === 'camera_frames') expect(include, id).toEqual(['scripts/lib/moonraker-camera.sh']);
      else if (id === 'summary') expect(include, id).toEqual(['scripts/lib/moonraker.sh', 'scripts/lib/moonraker-camera.sh']);
      else if (files.includes(id)) expect(include, id).toEqual(['scripts/lib/moonraker-files.sh']);
      else expect(include, id).toEqual(['scripts/lib/moonraker.sh']);
      expect(include.every(one => one.startsWith('scripts/lib/') && one.endsWith('.sh')), id).toBe(true);
    }
  });

  it('refreshes every 15 seconds and caches for 15, and asks for a strict Moonraker address', () => {
    expect(widget.refresh_interval).toBe(15);
    expect(widget.spec.data.cacheSec).toBe(15);
    expect(widget.spec.datasets.summary.cacheSec).toBe(15);
    const settings = widget.config_schema as { key: string; default?: unknown; requires_permission?: string }[];
    expect(settings.map(s => s.key)).toEqual([
      'moonraker_url', 'title', 'control', 'pla_nozzle', 'petg_nozzle', 'abs_nozzle', 'tpu_nozzle', 'pla_bed',
      'petg_bed', 'abs_bed', 'tpu_bed', 'camera', 'camera_name', 'camera_url', 'camera_every_sec',
      'camera_keep_every_sec', 'camera_keep_days', 'camera_max_mb',
    ]);
    // The control switch, the address and every preset are guarded by the admin permission of this package: pointing
    // the widget at another printer, or changing what "preheat" heats to, is an admin's decision, not a viewer's.
    expect(settings.filter(s => s.requires_permission).map(s => s.key)).toEqual([
      'moonraker_url', 'control', 'pla_nozzle', 'petg_nozzle', 'abs_nozzle', 'tpu_nozzle', 'pla_bed', 'petg_bed',
      'abs_bed', 'tpu_bed', 'camera_url',
    ]);
    for (const setting of settings.filter(s => s.requires_permission)) {
      expect(setting.requires_permission, setting.key).toBe('klipper.admin');
    }
    expect(settings[2].requires_permission).toBe('klipper.admin');
    expect(settings[2].default).toBe('status');
    // The presets are the ones the README documents.
    expect(settings.slice(3, 7).map(s => s.default)).toEqual([200, 235, 245, 220]);
    expect(settings.slice(7, 11).map(s => s.default)).toEqual([60, 80, 100, 50]);
    expect(settings[0].default).toBe('http://127.0.0.1:7125');
    const params = (widget.spec.scripts.status as { params: Record<string, { pattern: string; default: string }> }).params;
    expect(params.moonraker_url.default).toBe('http://127.0.0.1:7125');
    const pattern = new RegExp(params.moonraker_url.pattern);
    for (const good of ['http://127.0.0.1:7125', 'https://printer.lan', 'http://192.168.1.50:7125', 'http://voron']) {
      expect(pattern.test(good), good).toBe(true);
    }
    for (const bad of ['http://127.0.0.1:7125/', 'http://user:pw@printer:7125', 'http://printer/gcodes', 'ftp://printer',
      'http://printer:7125?x=1', 'printer:7125', 'http://printer:7125 #x']) {
      expect(pattern.test(bad), bad).toBe(false);
    }
  });

  it('declares the eight history metrics, each computed from the widget’s own data', () => {
    const metrics = widget.spec.metrics as { name: string; from?: { agg: string; field?: string; path?: string } }[];
    expect(metrics.map(m => m.name)).toEqual([
      'klipper.extruder_temp', 'klipper.bed_temp', 'klipper.progress', 'klipper.printing',
      'klipper.paused', 'klipper.failed', 'klipper.ready', 'klipper.disk_used_pct',
    ]);
    for (const metric of metrics) expect(metric.from, metric.name).toBeDefined();
  });
});

describe('the Klipper views', () => {
  const manifest = validateManifest(raw);
  if (!manifest.ok) throw new Error(manifest.error);
  const widget = manifest.value.widgets[0];
  const view = widget.spec?.view;
  if (!view) throw new Error('the Klipper spec has no view');
  const blocks = (view.blocks ?? []) as Block[];
  const looks = ['print', 'temperatures', 'compact'];
  const CONTEXT_PATH_RE = /^(datasets|context|config|state|server|lookups|collect)\./;
  const pathIn = (ctx: { data?: unknown; config?: Record<string, unknown> }, p: string) =>
    CONTEXT_PATH_RE.test(p) ? getPath(ctx, p) : getPath(ctx.data, p);

  const printing = (): Reading => ({
    available: true, notice: '', state: 'printing', stateLabel: 'Printing', tone: 'success', klipperState: 'ready',
    message: '', filename: 'benchy.gcode', progressPct: 42, elapsedSec: 600, remainingSec: 3000, remainingLabel: '50 min', layer: 12, layers: 120,
    extruders: [{ name: 'extruder', label: 'Nozzle', temp: 210.4, target: 210, targetLabel: '210 °C' }],
    nozzle: { name: 'extruder', label: 'Nozzle', temp: 210.4, target: 210, targetLabel: '210 °C' },
    bed: { name: 'bed', label: 'Bed', temp: 60.2, target: 60, targetLabel: '60 °C' },
    heaters: [{ name: 'bed', label: 'Bed', temp: 60.2, target: 60, targetLabel: '60 °C' },
      { name: 'chamber', label: 'Chamber', temp: 34.9, target: 35, targetLabel: '35 °C' }],
    sensors: [{ name: 'board', label: 'Board', temp: 41.3 }],
    filament: [{ name: 'runout', label: 'Runout', detected: true, enabled: true }],
    fanPct: 75, klipperVersion: 'v0.12.0-115', moonrakerVersion: 'v0.8.0-42', memAvailMb: 512, load: 0.42,
    diskFreeBytes: 59e9, diskUsedPct: 41,
    flags: { printing: 1, paused: 0, failed: 0, ready: 1, filamentOut: 0 },
    camera: { configured: true, name: 'webcam', rotation: 0, flipHorizontal: false, flipVertical: false },
  });

  const idle = (): Reading => ({
    available: true, notice: '', state: 'standby', stateLabel: 'Idle', tone: '', klipperState: 'ready', message: '',
    extruders: [{ name: 'extruder', label: 'Nozzle', target: 0 }],
    nozzle: { name: 'extruder', label: 'Nozzle', target: 0 },
    heaters: [{ name: 'bed', label: 'Bed', target: 0 }], sensors: [], filament: [], flags: { printing: 0, paused: 0, failed: 0, ready: 1, filamentOut: 0 },
  });

  const unknown = (): Reading => ({
    available: true, notice: 'The print state could not be read from Klipper, so this widget does not know whether the '
      + 'printer is idle or printing.', state: 'unknown', stateLabel: 'State unknown', tone: 'warning',
    klipperState: 'ready', message: '', extruders: [{ name: 'extruder', label: 'Nozzle', temp: 22.1, target: 0 }],
    nozzle: { name: 'extruder', label: 'Nozzle', temp: 22.1, target: 0 }, heaters: [], sensors: [], filament: [],
    flags: { ready: 1 },
  });

  const disconnected = (): Reading => ({
    available: true, notice: 'Moonraker is running, but Klipper is not connected.', state: 'disconnected',
    stateLabel: 'Klipper not connected', tone: 'warning', klipperState: 'disconnected', message: '',
    extruders: [], heaters: [], sensors: [], filament: [], flags: { printing: 0, paused: 0, failed: 0, ready: 0, filamentOut: 0 },
  });

  const stopped = (): Reading => ({
    ...printing(), state: 'error', stateLabel: 'Klipper shutdown', tone: 'danger', klipperState: 'shutdown',
    notice: 'Klipper stopped with an error.', message: 'Klipper reports: SHUTDOWN after MCU shutdown',
    flags: { printing: 0, paused: 0, failed: 1, ready: 0, filamentOut: 0 },
  });

  const states: [string, Reading][] = [
    ['printing', printing()], ['idle', idle()], ['unknown', unknown()], ['disconnected', disconnected()],
    ['shutdown', stopped()],
  ];

  for (const [name, data] of states) {
    it(`resolves every visible path and fills every table (${name})`, () => {
      for (const look of looks) {
        const ctx = { data, config: { look } };
        for (const block of blocks) {
          if (block.when && !evalCond(block.when, ctx)) continue;
          const p = (block as { path?: unknown }).path;
          if (typeof p === 'string') expect(pathIn(ctx, p), `${name}/${look}: ${block.type} path ${p}`).not.toBeUndefined();
          if (block.type === 'view') {
            const rows = pathIn(ctx, (block as { path: string }).path);
            expect(Array.isArray(rows), `${name}/${look}: table rows`).toBe(true);
          }
          if (block.type === 'stat') {
            // Every tile of the block resolves to a value or a sub-line: no tile is left blank.
            for (const item of block.items) {
              const picked = pickAdaptive(item as StatItem, ctx);
              if (picked) expect(picked.value ?? picked.count, `${name}/${look}: ${item.label}`).toBeDefined();
            }
          }
        }
      }
    });
  }

  it('tones the state tile by the state: success, warning, danger, and a warning when it is unknown', () => {
    const tile = (data: Reading, look: string) => {
      const ctx = { data, config: { look } };
      const stat = blocks.find(b => b.type === 'stat' && evalCond(b.when ?? {}, ctx)) as Extract<Block, { type: 'stat' }>;
      const item = stat.items[0] as unknown as { tone?: Record<string, unknown> };
      for (const [tone, cond] of Object.entries(item.tone ?? {})) if (evalCond(cond as never, ctx)) return tone;
      return '';
    };
    expect(tile(printing(), 'print')).toBe('success');
    expect(tile({ ...printing(), state: 'paused', stateLabel: 'Paused' }, 'print')).toBe('warning');
    expect(tile(stopped(), 'print')).toBe('danger');
    expect(tile(unknown(), 'print')).toBe('warning');
    expect(tile(disconnected(), 'compact')).toBe('warning');
  });

  it('says "no filament" in one line, and only asks for a resume while the print is paused', () => {
    const notices = blocks.filter(b => b.type === 'notice' && (b as { text: string }).text.startsWith('No filament'));
    expect(notices.map(n => (n as { text: string }).text)).toEqual([
      'No filament detected.',
      'No filament detected. Load filament, then resume.',
    ]);
    const noFilament = (state: string): Reading => ({
      ...printing(), state, stateLabel: state,
      flags: { printing: state === 'printing' ? 1 : 0, paused: state === 'paused' ? 1 : 0, failed: 0, ready: 1, filamentOut: 1 },
    });
    const shows = (notice: Block, data: Reading, look: string) =>
      evalCond((notice as { when: Parameters<typeof evalCond>[0] }).when, { data, config: { look } });
    // While it prints, nothing is paused: the notice does not tell anyone to resume.
    expect(shows(notices[0], noFilament('printing'), 'print')).toBe(true);
    expect(shows(notices[1], noFilament('printing'), 'print')).toBe(false);
    expect(shows(notices[0], noFilament('paused'), 'print')).toBe(false);
    expect(shows(notices[1], noFilament('paused'), 'print')).toBe(true);
    // An idle printer with an empty sensor is not an interruption: no notice.
    expect(shows(notices[0], noFilament('standby'), 'print')).toBe(false);
    // The compact look is one tile: a notice there would push the state out of it.
    expect(shows(notices[0], noFilament('printing'), 'compact')).toBe(false);
    expect(shows(notices[1], noFilament('paused'), 'compact')).toBe(false);
    // The Temperatures look lists the sensor itself.
    expect(shows(notices[0], noFilament('printing'), 'temperatures')).toBe(false);
  });

  it('shows the plain sentence of a state it could not read', () => {
    const warning = blocks.find(b => b.type === 'notice'
      && JSON.stringify(b).includes('"in":["disconnected","startup","unknown"]'))!;
    expect(evalCond(warning.when!, { data: unknown(), config: { look: 'print' } })).toBe(true);
    expect(evalCond(warning.when!, { data: idle(), config: { look: 'print' } })).toBe(false);
  });

  it('splits into one tile per number once the widget is tall enough, in the order of importance', () => {
    const ctx = { data: printing(), config: { look: 'print' } };
    const tall = blocks.filter((b): b is Extract<Block, { type: 'stat' }> => b.type === 'stat'
      && evalCond(b.when ?? {}, ctx) && fitsBox(b, 'sm', 'lg'));
    expect(tall).toHaveLength(1);
    const shown = tall[0].items.map(item => pickAdaptive(item as StatItem, ctx)).filter(Boolean) as StatItem[];
    expect(shown.map(item => item.label)).toEqual(['State', 'Progress', 'Left', 'Nozzle', 'Bed', 'Layer']);
    expect(shown[0].value).toBe('{data.stateLabel}');
    expect(shown[1].bar).toBe('{data.progressPct}');
    expect(shown[1].decimals).toBe(0);
    expect(shown[2].format).toBe('duration');
    expect(shown[3].sub).toBe('target {data.nozzle.targetLabel}');
    // The layer is "12 / 120" when both numbers are known, and never loses the total.
    expect(shown[5].value).toBe('{data.layer} / {data.layers}');
    expect(shown[5].alternatives?.map(a => a.label)).toEqual(['Layer', 'Layers']);
    // Below `md` tall the same numbers share one tile instead: the state as its label, the percentage as its value.
    const short = blocks.filter((b): b is Extract<Block, { type: 'stat' }> => b.type === 'stat'
      && evalCond(b.when ?? {}, ctx) && fitsBox(b, 'xs', 'sm'));
    expect(short).toHaveLength(1);
    expect(short[0].items).toHaveLength(1);
  });

  it('leads the bottom line with the time left, then the file name, and keeps every pair in its hover title', () => {
    const ctx = { data: printing(), config: { look: 'print' } };
    const info = blocks.filter((b): b is Extract<Block, { type: 'info' }> => b.type === 'info' && evalCond(b.when ?? {}, ctx));
    expect(info).toHaveLength(1);
    expect(visibleInfo(info[0].items, ctx)[0]).toMatchObject({ label: 'Left', value: '{data.remainingLabel}' });
    expect(visibleInfo(info[0].items, ctx)[1]).toEqual({ label: 'File', value: '{data.filename}', when: { field: 'data.filename', exists: true } });
  });

  it('puts the numbers the tiles cannot hold on the info line, most important first', () => {
    const ctx = { data: printing(), config: { look: 'print' } };
    const info = blocks.filter((b): b is Extract<Block, { type: 'info' }> => b.type === 'info' && evalCond(b.when ?? {}, ctx));
    expect(info).toHaveLength(1);
    expect(visibleInfo(info[0].items, ctx).map(pair => pair.label))
      .toEqual(['Left', 'File', 'Nozzle', 'Bed', 'Layer', 'Elapsed', 'Fan', 'Klipper']);
    expect(visibleInfo(info[0].items, ctx).map(pair => pair.value)).toEqual([
      '{data.remainingLabel}', '{data.filename}', '{data.nozzle.temp}/{data.nozzle.targetLabel}',
      '{data.bed.temp}/{data.bed.targetLabel}', '{data.layer} / {data.layers}', '{data.elapsedSec}', '{data.fanPct}',
      '{data.klipperVersion}',
    ]);
    // An idle printer has no file and no time left, so the line starts at the heaters and stays calm.
    const idleInfo = visibleInfo(info[0].items, { data: idle(), config: { look: 'print' } });
    expect(idleInfo).toEqual([]);
  });

  it('leaves an idle printer calm: one state tile, no 0 % bar, no empty time or layer tile', () => {
    const ctx = { data: idle(), config: { look: 'print' } };
    const stat = blocks.find(b => b.type === 'stat' && evalCond(b.when ?? {}, ctx)) as Extract<Block, { type: 'stat' }>;
    const shown = stat.items.map(item => pickAdaptive(item as StatItem, ctx)).filter(Boolean) as StatItem[];
    expect(shown.map(item => item.label)).toEqual(['State']);
    const info = blocks.find(b => b.type === 'info' && evalCond(b.when ?? {}, ctx)) as Extract<Block, { type: 'info' }>;
    expect(visibleInfo(info.items, ctx)).toEqual([]);
  });

  it('shows the state, the percent and the time left in one compact tile', () => {
    const ctx = { data: printing(), config: { look: 'compact' } };
    const stat = blocks.find(b => b.type === 'stat' && evalCond(b.when ?? {}, ctx)) as Extract<Block, { type: 'stat' }>;
    // One item, so one tile: the state is its label, the percentage its value, the time left its sub-line.
    expect(stat.items).toHaveLength(1);
    const shown = pickAdaptive(stat.items[0] as StatItem, ctx)!;
    expect(shown.label).toBe('{data.stateLabel}');
    expect(shown.value).toBe('{data.progressPct}');
    expect(shown.unit).toBe('%');
    expect(shown.decimals).toBe(0);
    expect(shown.bar).toBe('{data.progressPct}');
    expect(shown.sub).toBe('{data.remainingLabel}');
    // Early in a print there is no time left yet: the same tile without the sub-line, never a second one.
    const early = { ...printing(), remainingSec: undefined, remainingLabel: undefined };
    const earlyShown = pickAdaptive(stat.items[0] as StatItem, { data: early, config: { look: 'compact' } })!;
    expect(earlyShown.value).toBe('{data.progressPct}');
    expect(earlyShown.sub).toBeUndefined();
    // An idle printer shows its state as the value.
    const idleShown = pickAdaptive(stat.items[0] as StatItem, { data: idle(), config: { look: 'compact' } })!;
    expect(idleShown).toMatchObject({ label: 'State', value: '{data.stateLabel}' });
    expect(stat.items).toHaveLength(1);
  });

  it('shows only what fits at each look\'s smallest size, and nothing clipped', () => {
    // The pixels a footprint takes on the dashboard's reference grid, then the widget body inside the frame: the
    // `p-3` padding (12 px a side) and the title strip (~36 px) come off it before the size classes are measured.
    // Sizes here are the manifest's whole steps; the grid stores and measures half steps.
    const boxOf = (size: { w: number; h: number }) => {
      const px = sizeInPixels(toGridSize(size));
      const body = { w: px.w - 24, h: px.h - 36 - 24 };
      return { width: body.w, height: body.h, size: sizeClassFor(body.w), heightSize: heightClassFor(body.h) };
    };
    const lookFloors = (id: string): { w: number; h: number }[] => {
      const looks = (widget.spec?.looks ?? { options: [] }) as {
        options: { id: string; min_size?: { w: number; h: number }; min_sizes?: { w: number; h: number }[] }[];
      };
      const look = looks.options.find(option => option.id === id)!;
      return look.min_sizes ?? (look.min_size ? [look.min_size] : []);
    };
    const shownAt = (look: string, size: { w: number; h: number }, data: Reading) => {
      const box = boxOf(size);
      const ctx = { data, config: { look } };
      const visible = blocks.filter(b => (!b.when || evalCond(b.when, ctx)) && fitsBox(b, box.size, box.heightSize));
      const stat = visible.find(b => b.type === 'stat') as Extract<Block, { type: 'stat' }> | undefined;
      const tiles = (stat?.items ?? [])
        .filter(item => fitsBox(item as StatItem, box.size, box.heightSize))
        .map(item => pickAdaptive(item as StatItem, ctx))
        .filter((item): item is StatItem => item !== null);
      const tables = visible.filter(b => b.type === 'view').map(b => (b as { path?: string }).path);
      const info = visible.filter(b => b.type === 'info').flatMap(b => visibleInfo((b as Extract<Block, { type: 'info' }>).items, ctx));
      const notices = visible.filter(b => b.type === 'notice').length;
      return { box, tiles, tables, info, notices };
    };

    // Print: one tile at the smallest size (the state as its label, the percentage as its value with the bar), and the
    // bottom line under it, which holds the numbers a single tile cannot.
    const printFloor = lookFloors('print');
    expect(printFloor).toEqual([{ w: 4, h: 3 }]);
    // The sizes as the manifest declares them (the parsed widget keeps them in its columns, not on the spec).
    const declared = raw.widgets[0] as { default_size: { w: number; h: number }; min_size: { w: number; h: number } };
    expect(declared.default_size).toEqual({ w: 6, h: 5 });
    expect(declared.min_size).toEqual({ w: 3, h: 2 });
    for (const size of printFloor) {
      const { tiles, info, box } = shownAt('print', size, printing());
      expect(tiles.map(t => t.label), `${size.w}x${size.h}`).toEqual(['{data.stateLabel}']);
      expect(tiles[0].value).toBe('{data.progressPct}');
      expect(tiles[0].bar).toBe('{data.progressPct}');
      // The tile is the whole width: the longest state label ("Cancelled") must fit it without clipping.
      expect(tileMinWidth(9), 'the framework agrees a full-width tile holds the longest state').toBeLessThanOrEqual(box.width);
      // The time left leads the bottom line (it has no tile below 280 px), then the file name; the rest follows in the order of importance.
      expect(info.map(pair => pair.label)).toEqual(['Left', 'File', 'Nozzle', 'Bed', 'Layer', 'Elapsed', 'Fan', 'Klipper']);
    }
    // The default size has one tile per number, in the order of importance, the temperatures included; only the layer
    // waits for a taller widget.
    const print = shownAt('print', declared.default_size, printing());
    expect(print.box).toMatchObject({ heightSize: 'md' });
    expect(print.tiles.map(t => t.label)).toEqual(['State', 'Progress', 'Nozzle', 'Bed']);
    expect(print.info[0].label).toBe('Left');
    expect(print.tiles[3].value).toBe('{data.bed.temp}');
    expect(shownAt('print', { w: 10, h: 6 }, printing()).tiles.map(t => t.label))
      .toEqual(['State', 'Progress', 'Left', 'Nozzle', 'Bed', 'Layer']);

    // Compact: one tile in every state, never two, and the state is always on it.
    const compactFloor = lookFloors('compact');
    expect(compactFloor).toEqual([{ w: 3, h: 2 }]);
    for (const [name, data] of states) {
      const { tiles, box } = shownAt('compact', compactFloor[0], data);
      expect(tiles, name).toHaveLength(1);
      const tile = tiles[0];
      const stateShown = tile.label === '{data.stateLabel}' || tile.value === '{data.stateLabel}';
      expect(stateShown, `${name}: the state is on the tile`).toBe(true);
      // The longest state label fits one full-width tile.
      expect(tileMinWidth(9), name).toBeLessThanOrEqual(box.width);
      if (data.state === 'printing' || data.state === 'paused') {
        expect(tile.value, name).toBe('{data.progressPct}');
        expect(tile.bar, name).toBe('{data.progressPct}');
      }
    }

    // Temperatures: the heaters table alone at the smallest sizes, so the nozzle and the bed always show; the other
    // two tables only appear with rows and with the height to show them.
    expect(lookFloors('temperatures')).toEqual([{ w: 4, h: 3 }]);
    for (const size of lookFloors('temperatures')) {
      expect(shownAt('temperatures', size, printing()).tables, `${size.w}x${size.h}`).toEqual(['heaters']);
    }
    // A taller widget gets the other two, and only when they have rows.
    expect(shownAt('temperatures', { w: 6, h: 5 }, printing()).tables).toEqual(['heaters', 'sensors', 'filament']);
    expect(shownAt('temperatures', { w: 6, h: 5 }, { ...printing(), sensors: [], filament: [] }).tables).toEqual(['heaters']);

    // The two notices of an unread or a stopped printer show at every floor, and nothing else appears twice.
    const paused = { ...printing(), state: 'paused', stateLabel: 'Paused', flags: { ...printing().flags, printing: 0, paused: 1 } };
    for (const [look, floors] of [['print', printFloor], ['compact', compactFloor], ['temperatures', lookFloors('temperatures')]] as const) {
      for (const floor of floors) {
        expect(shownAt(look, floor, stopped()).notices, `${look}/${floor.w}x${floor.h}: error notice`).toBe(1);
        expect(shownAt(look, floor, unknown()).notices, `${look}/${floor.w}x${floor.h}: unread notice`).toBe(1);
        // The two looks built on tiles still draw one; Temperatures is a table and has no tile to draw.
        if (look !== 'temperatures') {
          expect(shownAt(look, floor, paused).tiles.length, `${look}: the paused state still draws`).toBeGreaterThan(0);
        }
      }
    }
  });

  it('lists every heater with its target and the sensors in the temperatures look', () => {
    const ctx = { data: printing(), config: { look: 'temperatures' } };
    const tables = blocks.filter(b => b.type === 'view' && evalCond(b.when ?? {}, ctx)) as Extract<Block, { type: 'view' }>[];
    expect(tables.map(t => (t as { path?: string }).path)).toEqual(['heaters', 'sensors', 'filament']);
    const heater = tables[0].view as { columns: { title: string; value: string }[] };
    expect(heater.columns.map(c => c.title)).toEqual(['Heater', 'Temp', 'Target']);
    // A target of 0 reads "off": the column shows the shaped label, not a formatted 0 °C.
    expect(heater.columns[2].value).toBe('{targetLabel}');
  });

  it('leaves out a sensors or filament table that has no rows, so the heaters keep the room', () => {
    const empty = { ...printing(), sensors: [], filament: [] };
    const tables = (data: Reading) => blocks
      .filter(b => b.type === 'view' && evalCond(b.when ?? {}, { data, config: { look: 'temperatures' } }))
      .map(t => (t as { path?: string }).path);
    expect(tables(empty)).toEqual(['heaters']);
    expect(tables(printing())).toEqual(['heaters', 'sensors', 'filament']);
  });
});

describe('the Klipper metrics', () => {
  const manifest = validateManifest(raw);
  if (!manifest.ok) throw new Error(manifest.error);
  const metrics = manifest.value.widgets[0].spec?.metrics;

  it('records every number of a printing printer', () => {
    const data = {
      available: true, state: 'printing', progressPct: 42.5, diskUsedPct: 41,
      extruders: [{ name: 'extruder', temp: 210.4, target: 210 }],
      heaters: [{ name: 'bed', temp: 60.2, target: 60 }, { name: 'chamber', temp: 34.9, target: 35 }],
      flags: { printing: 1, paused: 0, failed: 0, ready: 1, filamentOut: 0 },
    };
    expect(extractMetrics(metrics as never, data)).toEqual({
      'klipper.extruder_temp': 210.4, 'klipper.bed_temp': 60.2, 'klipper.progress': 42.5,
      'klipper.printing': 1, 'klipper.paused': 0, 'klipper.failed': 0, 'klipper.ready': 1, 'klipper.disk_used_pct': 41,
    });
  });

  it('omits a number it does not know instead of storing a fake 0', () => {
    // An idle printer with cold heaters: no progress, no temperatures, no disk figure yet.
    const data = {
      available: true, state: 'standby', extruders: [{ name: 'extruder', target: 0 }], heaters: [{ name: 'bed', target: 0 }],
      flags: { printing: 0, paused: 0, failed: 0, ready: 1, filamentOut: 0 },
    };
    const recorded = extractMetrics(metrics as never, data);
    expect(recorded).toEqual({ 'klipper.printing': 0, 'klipper.paused': 0, 'klipper.failed': 0, 'klipper.ready': 1 });
    expect('klipper.progress' in recorded).toBe(false);
    expect('klipper.extruder_temp' in recorded).toBe(false);
    expect('klipper.bed_temp' in recorded).toBe(false);
  });

  it('records no print flag when the state could not be read', () => {
    const recorded = extractMetrics(metrics as never, { available: true, state: 'unknown', flags: { ready: 0 } });
    expect(recorded).toEqual({ 'klipper.ready': 0 });
    expect('klipper.printing' in recorded).toBe(false);
    expect('klipper.paused' in recorded).toBe(false);
    expect('klipper.failed' in recorded).toBe(false);
  });

  it('records nothing at all when Moonraker could not be read', () => {
    expect(extractMetrics(metrics as never, { available: false, notice: 'Moonraker is not reachable.' })).toEqual({});
  });
});

describe.skipIf(!hasSh || !hasPython)('the Klipper script against a fake Moonraker', () => {
  it('reads an idle printer: state, versions, temperatures and the disk', async () => {
    const status = printingStatus({ filename: '', state: 'standby', print_duration: 0, total_duration: 0 });
    (status as Obj).virtual_sdcard = { path: '', progress: 0, is_active: false };
    (status as Obj).display_status = { progress: 0, message: null };
    const { data, requests } = await collect(world({ status }));
    expectAllowed(requests);
    expect(data.available).toBe(true);
    expect(data.notice).toBe('');
    expect(data.state).toBe('standby');
    expect(data.stateLabel).toBe('Idle');
    expect(data.tone).toBe('');
    expect(data.klipperState).toBe('ready');
    expect(data.filename).toBeUndefined();
    expect(data.progressPct).toBeUndefined();
    expect(data.remainingSec).toBeUndefined();
    expect(data.layer).toBeUndefined();
    expect(data.layers).toBeUndefined();
    expect(data.extruders).toEqual([{ name: 'extruder', label: 'Nozzle', temp: 210.4, target: 210, targetLabel: '210 °C' }]);
    expect(data.bed).toEqual({ name: 'bed', label: 'Bed', temp: 60.2, target: 60, targetLabel: '60 °C' });
    expect(data.fanPct).toBe(75);
    // `/printer/info` reports `software_version`; there is no `klippy_version` in a real answer.
    expect(data.klipperVersion).toBe('v0.13.0-311-g6c2d0c0b');
    expect(data.moonrakerVersion).toBe('v0.10.0-42');
    expect(data.memAvailMb).toBe(512);
    expect(data.load).toBe(0.42);
    expect(data.diskFreeBytes).toBe(59e9);
    expect(data.diskUsedPct).toBe(41);
    expect(data.flags).toEqual({ printing: 0, paused: 0, failed: 0, ready: 1, filamentOut: 0 });
    // The gcodes folder is listed for the disk figure when there is no file to ask about.
    expect(requests.some(r => r.path.startsWith('/server/files/directory?path=gcodes'))).toBe(true);
  });

  it('reads a heating printer: the targets are there, the temperatures are still low', async () => {
    const status = printingStatus({ filename: '', state: 'standby' });
    (status as Obj).extruder = { temperature: 148.6, target: 210 };
    (status as Obj).heater_bed = { temperature: 31.2, target: 60 };
    const { data, requests } = await collect(world({ status }));
    expectAllowed(requests);
    expect(data.stateLabel).toBe('Idle');
    expect(data.extruders?.[0]).toMatchObject({ temp: 148.6, target: 210 });
    expect(data.bed).toMatchObject({ temp: 31.2, target: 60 });
    expect(data.progressPct).toBeUndefined();
  });

  it('reads a print: progress, elapsed, time left from the slicer estimate and the layer count from the metadata', async () => {
    const { data, requests } = await collect(world());
    expectAllowed(requests);
    expect(data.state).toBe('printing');
    expect(data.stateLabel).toBe('Printing');
    expect(data.tone).toBe('success');
    expect(data.filename).toBe('benchy.gcode');
    expect(data.progressPct).toBe(42);
    expect(data.elapsedSec).toBe(600);
    expect(data.remainingSec).toBe(3000);
    expect(data.layers).toBe(120);
    expect(data.layer).toBeUndefined();
    expect(data.nozzle).toEqual({ name: 'extruder', label: 'Nozzle', temp: 210.4, target: 210, targetLabel: '210 °C' });
    expect(data.flags).toEqual({ printing: 1, paused: 0, failed: 0, ready: 1, filamentOut: 0 });
    expect(requests.some(r => r.path.startsWith('/server/files/metadata?filename=benchy.gcode'))).toBe(true);
    expect(requests.some(r => r.path.startsWith('/server/files/directory'))).toBe(true);
    // The bed is asked for: without `heater_bed` in the object list there is no bed temperature at all.
    expect(requests.find(r => r.path.startsWith('/printer/objects/query'))!.path).toContain('heater_bed');
  });

  it('reads a paused print, and the remaining time from the progress when there is no estimate', async () => {
    const status = printingStatus({ state: 'paused' });
    const { data, requests } = await collect(world({ status, over: { '/server/files/metadata': { status: 200 } }, metadata: metadataAnswer({ estimated_time: null, layer_count: null }) }));
    expectAllowed(requests);
    expect(data.stateLabel).toBe('Paused');
    expect(data.tone).toBe('warning');
    expect(data.flags?.paused).toBe(1);
    // 42 % after 600 s: about 828 s left, from the progress instead of a missing estimate.
    expect(data.remainingSec).toBe(829);
    expect(data.layers).toBeUndefined();
  });

  it('reports nothing left to wait for a complete print', async () => {
    const status = printingStatus({ state: 'complete', print_duration: 3600 });
    (status as Obj).virtual_sdcard = { progress: 1, is_active: false };
    const { data, requests } = await collect(world({ status }));
    expectAllowed(requests);
    expect(data.stateLabel).toBe('Complete');
    expect(data.progressPct).toBe(100);
    expect(data.remainingSec).toBeUndefined();
    expect(data.layers).toBe(120);
    expect(data.flags).toEqual({ printing: 0, paused: 0, failed: 0, ready: 1, filamentOut: 0 });
  });

  it('reports a print error with Klipper’s own message', async () => {
    const status = printingStatus({ state: 'error', message: 'Print halted due to heater error' });
    const { data, requests } = await collect(world({ status }));
    expectAllowed(requests);
    expect(data.state).toBe('error');
    expect(data.stateLabel).toBe('Error');
    expect(data.tone).toBe('danger');
    expect(data.message).toBe('Print halted due to heater error');
    expect(data.notice).toContain('The print stopped with an error');
    expect(data.flags?.failed).toBe(1);
    expect(data.flags?.ready).toBe(1);
  });

  it('the fake Moonraker answers like the real one, so a wrong field name cannot pass', async () => {
    // The three bugs this fake was built to catch: a field the script never asked for, a wrapped document read as a
    // plain one, and a version under the wrong name.
    const fake = await startFake(world());
    fakes.push(fake);
    const info = await (await fetch(`${fake.url}/printer/info`)).json();
    expect(info.result.software_version).toBe('v0.13.0-311-g6c2d0c0b');
    expect(info.result.klippy_version).toBeUndefined();
    const server = await (await fetch(`${fake.url}/server/info`)).json();
    expect(server.result.moonraker_version).toBe('v0.10.0-42');
    // The query returns only the objects it was asked for, and refuses one this printer does not have.
    const asked = await (await fetch(`${fake.url}/printer/objects/query?print_stats&extruder`)).json();
    expect(Object.keys(asked.result.status).sort()).toEqual(['extruder', 'print_stats']);
    expect((await fetch(`${fake.url}/printer/objects/query?print_stats&does_not_exist`)).status).toBe(400);
    // The plain file list carries no metadata at all, whatever `extended` says: a real Moonraker ignores it there.
    const listed = await (await fetch(`${fake.url}/server/files/list?root=gcodes&extended=true`)).json();
    expect(listed.result).toEqual([
      { path: 'benchy.gcode', modified: 1700000000, size: 1048576, permissions: 'rw' },
      { path: 'parts/bracket.gcode', modified: 1700000000, size: 1048576, permissions: 'rw' },
    ]);
    // The directory endpoint answers one folder: a file is named without it (`filename`, not `path`), the folders below
    // it come in `dirs`, and the disk usage sits beside both.
    const directory = await (await fetch(`${fake.url}/server/files/directory?path=gcodes&extended=true`)).json();
    expect(directory.result.dirs).toEqual([{ dirname: 'parts', modified: 1700000000, size: 0, permissions: 'rw' }]);
    expect(directory.result.files).toHaveLength(1);
    expect(directory.result.files[0]).toMatchObject({ filename: 'benchy.gcode', size: 1048576, slicer: 'PrusaSlicer' });
    expect(directory.result.files[0].path).toBeUndefined();
    expect(directory.result.disk_usage.total).toBe(100e9);
    const parts = await (await fetch(`${fake.url}/server/files/directory?path=gcodes/parts&extended=false`)).json();
    expect(parts.result.files).toEqual([{ filename: 'bracket.gcode', modified: 1700000000, size: 1048576, permissions: 'rw' }]);
    expect(parts.result.files[0].slicer).toBeUndefined();
    const metadata = await (await fetch(`${fake.url}/server/files/metadata?filename=benchy.gcode`)).json();
    expect(metadata.result.layer_count).toBe(120);
  });

  it('says the print state is unknown, not idle, when the object query fails', async () => {
    const { data, requests } = await collect(world({ over: { '/printer/objects/query': { status: 500 } } }));
    expectAllowed(requests);
    expect(data.available).toBe(true);
    expect(data.state).toBe('unknown');
    expect(data.stateLabel).toBe('State unknown');
    expect(data.tone).toBe('warning');
    expect(data.notice).toContain('does not know whether the printer is idle or printing');
    expect(data.notice).toContain('HTTP 500');
    // Nothing says the printer is idle, and the metrics that would say so are left out.
    expect(data.flags).toEqual({ ready: 1 });
    expect(data.progressPct).toBeUndefined();
  });

  it('says the print state is unknown when Klipper reports no print_stats', async () => {
    const { data } = await collect(world({ objects: ['webhooks', 'extruder', 'fan'] }));
    expect(data.state).toBe('unknown');
    expect(data.stateLabel).toBe('State unknown');
    // `ready` is known from /printer/info; whether a print runs is not.
    expect(data.flags).toEqual({ ready: 1, filamentOut: 0 });
    expect(data.extruders).toHaveLength(1);
  });

  it('says the print state is unknown when even the object list failed', async () => {
    const { data, requests } = await collect(world({ over: { '/printer/objects/list': { status: 500 } } }));
    expectAllowed(requests);
    expect(data.state).toBe('unknown');
    expect(data.notice).toContain('HTTP 500');
    expect(data.flags).toEqual({ ready: 1 });
  });

  it('lists one entry per sensor when Klipper reports the same sensor twice', async () => {
    const status = printingStatus();
    (status as Obj)['temperature_host mcu'] = { temperature: 55.5 };
    (status as Obj)['temperature_sensor mcu'] = { temperature: 54.4 };
    const { data } = await collect(world({
      status, objects: ['webhooks', 'print_stats', 'heater_bed', 'temperature_host mcu', 'temperature_sensor mcu'],
    }));
    expect(data.sensors).toEqual([{ name: 'mcu', label: 'Mcu', temp: 54.4 }]);
  });

  it('ignores a filament sensor that is turned off', async () => {
    const status = printingStatus();
    (status as Obj)['filament_switch_sensor runout'] = { filament_detected: false, enabled: false };
    const { data } = await collect(world({ status, objects: [...DEFAULT_OBJECTS, 'filament_switch_sensor runout'] }));
    expect(data.filament).toEqual([{ name: 'runout', label: 'Runout', detected: false, enabled: false }]);
    expect(data.flags?.filamentOut).toBe(0);
  });

  it('reads the disk in every state where Klipper answers, so the metric has no holes', async () => {
    const cases: [string, World][] = [
      ['idle', world({ status: printingStatus({ filename: '', state: 'standby' }) })],
      ['printing', world()],
      ['paused', world({ status: printingStatus({ state: 'paused' }) })],
      ['print error', world({ status: printingStatus({ state: 'error' }) })],
      ['shutdown', world({ info: { state: 'shutdown' } })],
      ['unknown', world({ over: { '/printer/objects/query': { status: 500 } } })],
    ];
    for (const [name, one] of cases) {
      const { data, requests } = await collect(one);
      expect(data.diskUsedPct, name).toBe(41);
      expect(data.diskFreeBytes, name).toBe(59e9);
      const call = requests.find(r => r.path.startsWith('/server/files/directory'));
      expect(call?.path, name).toBe('/server/files/directory?path=gcodes&extended=false');
    }
  });

  it('says Klipper is not connected when Moonraker answers 503 for the printer endpoints', async () => {
    const fake = await startFake(world({
      server: { klippy_connected: false, klippy_state: 'shutdown' },
      over: { '/printer/info': { status: 503 }, '/printer/objects/list': { status: 503 } },
    }));
    fakes.push(fake);
    const run = await runScript('status', { moonraker_url: fake.url });
    expect(run.code, run.stderr).toBe(0);
    const data = JSON.parse(run.stdout);
    expectAllowed(fake.requests);
    expect(data.available).toBe(true);
    expect(data.state).toBe('disconnected');
    expect(data.stateLabel).toBe('Klipper not connected');
    expect(data.tone).toBe('warning');
    expect(data.notice).toContain('Klipper is not connected');
    expect(data.notice).toContain('Start Klipper');
    expect(data.moonrakerVersion).toBe('v0.10.0-42');
    // Klipper is not connected, so whether a print is running is unknown, not 0.
    expect(data.flags).toEqual({ ready: 0 });
  });

  it('says Klipper stopped with an error on a shutdown, and still reads the temperatures', async () => {
    const { data, requests } = await collect(world({
      info: { state: 'shutdown', state_message: 'Klipper reports: SHUTDOWN after MCU shutdown' },
      status: printingStatus({ state: 'printing' }),
    }));
    expectAllowed(requests);
    expect(data.available).toBe(true);
    expect(data.state).toBe('error');
    expect(data.stateLabel).toBe('Klipper shutdown');
    expect(data.klipperState).toBe('shutdown');
    expect(data.tone).toBe('danger');
    expect(data.message).toBe('Klipper reports: SHUTDOWN after MCU shutdown');
    expect(data.notice).toContain('FIRMWARE_RESTART');
    expect(data.flags?.failed).toBe(1);
    expect(data.flags?.ready).toBe(0);
    expect(data.flags?.printing).toBe(0);
    expect(data.extruders?.[0].temp).toBe(210.4);
    expect(data.progressPct).toBeUndefined();
  });

  it('says a login is required when Moonraker answers 401', async () => {
    const fake = await startFake(world({ over: { '/server/info': { status: 401 } } }));
    fakes.push(fake);
    const run = await runScript('status', { moonraker_url: fake.url });
    expect(run.code, run.stderr).toBe(0);
    const data = JSON.parse(run.stdout);
    expectAllowed(fake.requests);
    expect(data.available).toBe(false);
    expect(data.notice).toContain('login');
    expect(data.notice).toContain('trusted_clients');
    expect(data.state).toBeUndefined();
  });

  it('still shows the print when Moonraker protects the file endpoints', async () => {
    const { data, requests } = await collect(world({ over: { '/server/files/metadata': { status: 401 } } }));
    expectAllowed(requests);
    expect(data.available).toBe(true);
    expect(data.stateLabel).toBe('Printing');
    expect(data.progressPct).toBe(42);
    // No slicer estimate, so the time left comes from the progress; the layer count is simply left out.
    expect(data.remainingSec).toBe(829);
    expect(data.layers).toBeUndefined();
  });

  it('says Moonraker is not reachable when nothing listens there', async () => {
    const fake = await startFake(world());
    const url = fake.url;
    await fake.close();
    const run = await runScript('status', { moonraker_url: url });
    expect(run.code, run.stderr).toBe(0);
    const data = JSON.parse(run.stdout);
    expect(data.available).toBe(false);
    expect(data.notice).toContain('not reachable');
    expect(data.notice).toContain('address and port');
  }, 20000);

  it('gives up after 4 seconds on a Moonraker that does not answer', async () => {
    const fake = await startFake({ ...world(), delayMs: 8000 });
    fakes.push(fake);
    const started = Date.now();
    const run = await runScript('status', { moonraker_url: fake.url });
    const elapsed = Date.now() - started;
    expect(run.code, run.stderr).toBe(0);
    const data = JSON.parse(run.stdout);
    expect(data.available).toBe(false);
    expect(data.notice).toContain('4 seconds');
    expect(elapsed).toBeGreaterThanOrEqual(3800);
    expect(elapsed).toBeLessThan(9000);
  }, 20000);

  it('refuses a redirect instead of following it', async () => {
    const fake = await startFake(world({ over: { '/server/info': { status: 302, location: 'http://example.invalid/moonraker' } } }));
    fakes.push(fake);
    const run = await runScript('status', { moonraker_url: fake.url });
    expect(run.code, run.stderr).toBe(0);
    const data = JSON.parse(run.stdout);
    expect(data.available).toBe(false);
    expect(data.notice).toContain('redirect');
    expect(fake.requests).toHaveLength(1);
  });

  it('reads no answer larger than 1 MB', async () => {
    const fake = await startFake(world({ over: { '/server/info': { big: true } } }));
    fakes.push(fake);
    const run = await runScript('status', { moonraker_url: fake.url });
    expect(run.code, run.stderr).toBe(0);
    const data = JSON.parse(run.stdout);
    expect(data.available).toBe(false);
    expect(data.notice).toContain('1 MB');
  });

  it('carries on when only the optional disk answer is oversized', async () => {
    const status = printingStatus({ filename: '', state: 'standby' });
    const { data } = await collect(world({ status, over: { '/server/files/directory': { big: true } } }));
    expect(data.available).toBe(true);
    expect(data.diskUsedPct).toBeUndefined();
    expect(data.diskFreeBytes).toBeUndefined();
    expect(data.stateLabel).toBe('Idle');
  });

  it('derives the layers from the metadata when Klipper reports no layer numbers', async () => {
    const status = printingStatus();
    (status.print_stats as Obj).info = { total_layer: null, current_layer: null };
    const { data } = await collect(world({ status }));
    expect(data.layer).toBeUndefined();
    expect(data.layers).toBe(120);
  });

  it('uses Klipper’s own layer numbers when it has them', async () => {
    const status = printingStatus();
    (status.print_stats as Obj).info = { total_layer: 120, current_layer: 44 };
    const { data } = await collect(world({ status, metadata: metadataAnswer({ layer_count: null }) }));
    expect(data.layer).toBe(44);
    expect(data.layers).toBe(120);
  });

  it('works on a printer without a heated bed', async () => {
    const status = printingStatus();
    delete (status as Obj).heater_bed;
    const { data } = await collect(world({ status, objects: ['webhooks', 'print_stats', 'virtual_sdcard', 'display_status', 'extruder', 'fan'] }));
    expect(data.bed).toBeUndefined();
    expect(data.heaters).toEqual([{ name: 'extruder', label: 'Nozzle', temp: 210.4, target: 210, targetLabel: '210 °C' }]);
    expect(data.extruders).toHaveLength(1);
    expect(data.stateLabel).toBe('Printing');
  });

  it('reads every extruder, heater, sensor and filament sensor, and asks for nothing else', async () => {
    const objects = [
      'webhooks', 'print_stats', 'virtual_sdcard', 'display_status', 'system_stats', 'fan',
      'extruder', 'extruder1', 'extruder2', 'heater_bed', 'heater_generic chamber', 'heater_generic dry_box',
      'temperature_sensor board', 'temperature_host pi', 'temperature_fan exhaust',
      'filament_switch_sensor runout', 'filament_motion_sensor motion', 'toolhead', 'gcode_move', 'idle_timeout',
    ];
    const status = printingStatus();
    Object.assign(status, {
      extruder1: { temperature: 200.2, target: 200 },
      extruder2: { temperature: null, target: 0 },
      'heater_generic chamber': { temperature: 34.9, target: 35 },
      'heater_generic dry_box': { temperature: 45.5, target: 45 },
      'temperature_sensor board': { temperature: 41.3 },
      'temperature_host pi': { temperature: 52.1 },
      'temperature_fan exhaust': { temperature: 30.1, target: 30, speed: 0.5 },
      'filament_switch_sensor runout': { filament_detected: false, enabled: true },
      'filament_motion_sensor motion': { filament_detected: true, enabled: false },
    });
    const { data, requests } = await collect(world({ status, objects }));
    expectAllowed(requests);
    expect(data.extruders?.map(e => e.label)).toEqual(['Nozzle', 'Nozzle 1', 'Nozzle 2']);
    expect(data.extruders?.[2].temp).toBeUndefined();
    // A cold heater says so in words: a target of 0 is "off", not "0 °C".
    expect(data.extruders?.[2].targetLabel).toBe('off');
    // Every heater in one list, the nozzles first: that is what the Temperatures look shows.
    expect(data.heaters?.map(h => h.name)).toEqual(['extruder', 'extruder1', 'extruder2', 'bed', 'chamber', 'dry_box', 'exhaust']);
    expect(data.heaters?.map(h => h.label)).toEqual(['Nozzle', 'Nozzle 1', 'Nozzle 2', 'Bed', 'Chamber', 'Dry box', 'Exhaust']);
    expect(data.sensors?.map(x => x.name)).toEqual(['board', 'pi']);
    // In the order Moonraker lists the objects (a stable order, not the order they were asked for).
    expect(data.filament).toEqual([
      { name: 'motion', label: 'Motion', detected: true, enabled: false },
      { name: 'runout', label: 'Runout', detected: false, enabled: true },
    ]);
    expect(data.flags?.filamentOut).toBe(1);
    const query = requests.find(r => r.path.startsWith('/printer/objects/query'))!.path;
    for (const name of ['heater_generic%20chamber', 'temperature_sensor%20board', 'filament_switch_sensor%20runout']) {
      expect(query).toContain(name);
    }
    // The objects this printer does not need are never asked for.
    for (const name of ['toolhead', 'gcode_move', 'idle_timeout']) expect(query).not.toContain(name);
  });

  it('URL-encodes a file name with spaces, +, quotes and unicode', async () => {
    const filename = 'my box+1 "x" ünïcode.gcode';
    const status = printingStatus({ filename });
    const { data, requests } = await collect(world({ status, metadata: metadataAnswer({ filename }) }));
    expectAllowed(requests);
    expect(data.filename).toBe(filename);
    const metadata = requests.find(r => r.path.startsWith('/server/files/metadata'))!.path;
    expect(metadata).toBe('/server/files/metadata?filename=my%20box%2B1%20%22x%22%20%C3%BCn%C3%AFcode.gcode');
  });

  it('keeps hostile values as data: HTML and newlines are not stripped, run or re-shaped', async () => {
    const filename = '<img src=x onerror=alert(1)>.gcode';
    const status = printingStatus({ filename, state: 'error', message: '<b>heater</b>\nMCU shutdown' });
    const { data, requests } = await collect(world({
      status,
      info: { state: 'shutdown', state_message: '<script>alert(1)</script>\nKlipper reports: SHUTDOWN' },
    }));
    expectAllowed(requests);
    expect(data.filename).toBe(filename);
    expect(data.message).toBe('<script>alert(1)</script>\nKlipper reports: SHUTDOWN');
    expect(data.stateLabel).toBe('Klipper shutdown');
  });

  it('refuses an address that is not a bare Moonraker address, without sending anything', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    for (const bad of [`${fake.url}/gcodes`, 'http://user:pw@127.0.0.1:7125', 'ftp://printer', 'not a url']) {
      const run = await runScript('status', { moonraker_url: bad });
      expect(run.code, run.stderr).toBe(0);
      const data = JSON.parse(run.stdout);
      expect(data.available, bad).toBe(false);
      expect(data.notice, bad).toContain('not valid');
    }
    expect(fake.requests).toEqual([]);
  });

  it('keeps proxy variables in the environment out of the request', async () => {
    const { data, requests } = await collect(world(), {
      env: { HTTP_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9' },
    });
    expectAllowed(requests);
    expect(data.available).toBe(true);
    expect(data.state).toBe('printing');
  });

  it('says so when python3 is missing instead of failing', async () => {
    // A PATH with sh and the usual tools but no python3.
    const empty = fs.mkdtempSync(path.join(process.cwd(), '.klipper-no-python-'));
    try {
      for (const tool of ['sh', 'cat', 'mktemp', 'rm']) {
        const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
        if (found) fs.symlinkSync(found, path.join(empty, tool));
      }
      const run = await runScript('status', { moonraker_url: 'http://127.0.0.1:7125' }, { PATH: empty });
      expect(run.code, run.stderr).toBe(0);
      const data = JSON.parse(run.stdout);
      expect(data.available).toBe(false);
      expect(data.notice).toContain('python3');
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it('the summary dataset is small, and says the same as the full data', async () => {
    const full = await collect(world());
    const compact = await collect(world(), { mode: 'summary' });
    // One request more than the full data: the summary also asks Moonraker which webcam the printer has, so the Control
    // page can turn its picture the way the camera asks for. The status poll itself asks nothing extra.
    expectAllowed(compact.requests, 7);
    expect(Object.keys(compact.data).sort()).toEqual([
      'available', 'bed', 'camera', 'elapsedSec', 'filename', 'flags', 'heaters', 'klipperState', 'klipperVersion',
      'layers', 'message', 'moonrakerVersion', 'notice', 'nozzle', 'progressPct', 'remainingLabel', 'remainingSec',
      'state', 'stateLabel', 'tone',
    ]);
    // The camera the printer has, and how its picture is to be drawn: no request per picture, and none for the status.
    expect(compact.data.camera).toEqual({ configured: true, name: 'webcam', rotation: 0, flipHorizontal: false,
      flipVertical: false });
    expect(compact.data.state).toBe(full.data.state);
    expect(compact.data.progressPct).toBe(full.data.progressPct);
    expect(compact.data.remainingSec).toBe(full.data.remainingSec);
    expect(compact.data.nozzle).toEqual(full.data.nozzle);
    expect(compact.data.bed).toEqual(full.data.bed);
    expect(compact.data.flags).toEqual(full.data.flags);
    expect(compact.data.extruders).toBeUndefined();
    expect(compact.data.heaters).toEqual(full.data.heaters);
    expect(compact.data.sensors).toBeUndefined();
  });

  it('only ever sends GET, only to the fixed paths, and at most six requests per run', async () => {
    const worlds: World[] = [
      world(),
      world({ status: printingStatus({ filename: '', state: 'standby' }) }),
      world({ status: printingStatus({ state: 'paused' }) }),
      world({ objects: ['webhooks', 'print_stats'] }),
      world({ info: { state: 'shutdown' } }),
    ];
    for (const one of worlds) {
      const { requests } = await collect(one);
      expectAllowed(requests);
    }
  });
});

describe('the Klipper scripts are read-only', () => {
  /** The scripts without their comments: what actually runs. */
  const code = (id: string) => composed(id).split('\n').filter(line => !/^\s*#/.test(line)).join('\n');

  it('never writes, never sends G-code and never touches a service', () => {
    for (const id of ['status', 'summary', 'guard']) {
      const text = code(id);
      // No command that changes the host, and no other HTTP client than the reader itself.
      for (const forbidden of [/\bsudo\b/, /\bsystemctl\b/, /\bcurl\b/, /\bwget\b/, /\bmkdir\b/, /\btee\b/,
        /\brm\s+-/]) {
        expect(text, `${id}: ${forbidden}`).not.toMatch(forbidden);
      }
      // Every path the reader asks for is a read below the configured address.
      expect(text).toContain('"/server/info"');
      expect(text).toContain('"/printer/info"');
      expect(text).toContain('"/printer/objects/list"');
      expect(text).toContain('"/printer/objects/query?"');
      expect(text).toContain('"/server/files/metadata?filename="');
      expect(text).toContain('"/server/files/directory?path=gcodes&extended=false"');
      expect(text).not.toContain('/printer/gcode');
      expect(text).not.toContain('/printer/print');
      expect(text).not.toContain('/machine/');
      expect(text).not.toContain('/server/files/upload');
      expect(text).not.toContain('/access/');
    }
  });

  it('makes no request that is not a GET', () => {
    for (const id of ['status', 'summary', 'guard']) {
      const text = code(id);
      expect(text).toContain('method="GET"');
      for (const method of ['"POST"', '"PUT"', '"PATCH"', '"DELETE"']) expect(text).not.toContain(method);
    }
  });

  it('ignores proxy variables, refuses redirects, caps an answer at 1 MB and keeps a 4 s / 10 s budget', () => {
    const text = code('status');
    expect(text).toContain('ProxyHandler({})');
    expect(text).toContain('HTTPRedirectHandler');
    expect(text).toContain('MAX_ANSWER_BYTES = 1024 * 1024');
    expect(text).toContain('REQUEST_TIMEOUT = 4.0');
    expect(text).toContain('TOTAL_BUDGET = 10.0');
  });
});

/** Every block of a screen, the ones inside `columns`, `section` and `tabs` included, in the order a page draws them. */
function walkBlocks(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const block of blocks) {
    out.push(block);
    const nested = block as { blocks?: Block[]; tabs?: { blocks: Block[] }[]; columns?: { blocks: Block[] }[] };
    if (Array.isArray(nested.blocks)) out.push(...walkBlocks(nested.blocks));
    if (Array.isArray(nested.tabs)) for (const tab of nested.tabs) out.push(...walkBlocks(tab.blocks));
    if (Array.isArray(nested.columns)) for (const column of nested.columns) out.push(...walkBlocks(column.blocks));
  }
  return out;
}

describe('the Klipper controls on the screens', () => {
  const manifest = validateManifest(raw);
  if (!manifest.ok) throw new Error(manifest.error);
  const spec = raw.widgets[0].spec as {
    actions: { id: string; label: string; permission?: string; when?: unknown; params?: Record<string, unknown>;
      confirm?: { text: string; destructive?: boolean } }[];
    view: { blocks: Block[] };
    screens: Record<string, { kind: string; load: Record<string, unknown>; blocks: Block[] }>;
    menu: { id: string; screen: string; label: string }[];
  };
  const actions = new Map(spec.actions.map(a => [a.id, a]));
  /** The action as the browser sees it: the parameters' defaults go with it, and the variants keep their conditions. */
  const publicAction = (id: string) => {
    const a = actions.get(id)!;
    return { id: a.id, label: a.label, permission: a.permission, when: a.when, params: a.params as never,
      variants: undefined } as unknown as Parameters<typeof actionApplies>[0];
  };

  /** What a person may run, given the permissions granted to them (the emergency stop comes with four of them). */
  const granted = (...permissions: string[]) => {
    const set = new Set(permissions);
    if (['klipper.start', 'klipper.pause', 'klipper.cancel', 'klipper.temperature'].some(p => set.has(p))) {
      set.add('klipper.estop');
    }
    return set;
  };

  /** The buttons one person sees on the Print look at one size: what the framework would draw, from the real rules. */
  const buttonsAt = (size: { w: number; h: number }, data: Reading, control: string, permissions: Set<string>) => {
    const px = sizeInPixels(toGridSize(size));
    const body = { w: px.w - 24, h: px.h - 36 - 24 };
    const ctx = { data, config: { look: 'print', control } };
    const block = spec.view.blocks.find(b => b.type === 'buttons' && (!b.when || evalCond(b.when, ctx))) as
      Extract<Block, { type: 'buttons' }> | undefined;
    if (!block) return [];
    if (!fitsBox(block, sizeClassFor(body.w), heightClassFor(body.h))) return [];
    return block.actions
      .map(id => publicAction(id))
      .filter(action => permissions.has(String(action.permission)) && actionApplies(action, ctx))
      .map(action => action.id);
  };

  const printing = (): Reading => ({
    available: true, notice: '', state: 'printing', stateLabel: 'Printing', tone: 'success', klipperState: 'ready',
    message: '', filename: 'benchy.gcode', progressPct: 42, elapsedSec: 600, remainingSec: 3000, remainingLabel: '50 min',
    layer: 12, layers: 120, nozzle: { name: 'extruder', label: 'Nozzle', temp: 210.4, target: 210, targetLabel: '210 °C' },
    bed: { name: 'bed', label: 'Bed', temp: 60.2, target: 60, targetLabel: '60 °C' },
    heaters: [], sensors: [], filament: [], fanPct: 75, diskFreeBytes: 59e9, diskUsedPct: 41,
    flags: { printing: 1, paused: 0, failed: 0, ready: 1, filamentOut: 0 },
  });
  const paused = (): Reading => ({ ...printing(), state: 'paused', stateLabel: 'Paused',
    flags: { printing: 0, paused: 1, failed: 0, ready: 1, filamentOut: 0 } });
  const idle = (): Reading => ({ available: true, notice: '', state: 'standby', stateLabel: 'Idle', tone: '',
    klipperState: 'ready', message: '', heaters: [], sensors: [], filament: [],
    flags: { printing: 0, paused: 0, failed: 0, ready: 1, filamentOut: 0 } });

  it('offers pause, cancel and the files on a printing printer, and only what fits', () => {
    const everything = granted('klipper.view', 'klipper.start', 'klipper.pause', 'klipper.cancel');
    // The default size shows the row; the smallest look hides it, and the menu stays.
    expect(buttonsAt({ w: 6, h: 5 }, printing(), 'control', everything)).toEqual(['pause', 'cancel']);
    expect(buttonsAt({ w: 4, h: 3 }, printing(), 'control', everything)).toEqual([]);
    expect(buttonsAt({ w: 6, h: 5 }, paused(), 'control', everything)).toEqual(['resume', 'cancel']);
    // An idle printer starts a file from the same row.
    expect(buttonsAt({ w: 6, h: 5 }, idle(), 'control', everything)).toEqual(['files_open']);
    // "Status only" hides every button of the row, whatever the state.
    for (const data of [printing(), paused(), idle()]) {
      expect(buttonsAt({ w: 6, h: 5 }, data, 'status', everything)).toEqual([]);
      expect(buttonsAt({ w: 6, h: 5 }, data, '', everything)).toEqual([]);
    }
    // A person without the permission of an action does not see its button.
    expect(buttonsAt({ w: 6, h: 5 }, printing(), 'control', granted('klipper.view'))).toEqual([]);
    expect(buttonsAt({ w: 6, h: 5 }, printing(), 'control', granted('klipper.view', 'klipper.pause')))
      .toEqual(['pause']);
    // Browsing the files needs the viewer permission alone: the screen can print and delete nothing without its own.
    expect(buttonsAt({ w: 6, h: 5 }, idle(), 'control', granted('klipper.view'))).toEqual(['files_open']);
  });

  it('never relies on hiding a button: the server refuses the same actions without it', () => {
    // `when` and the permission of an action only decide what the browser draws: `actionApplies` is the whole rule,
    // and the package's scripts check the setting and the printer's state again, on the server (see the control tests).
    expect(actions.get('pause')!.when).toEqual({ all: [{ field: 'config.control', equals: 'control' },
      { field: 'data.state', equals: 'printing' }] });
    // `start` and `delete_file` are row buttons: their table carries the condition (see the Files table test).
    for (const id of ['pause', 'resume', 'cancel', 'emergency_stop', 'set_temperature', 'preheat', 'heaters_off',
      'firmware_restart']) {
      const a = actions.get(id)!;
      expect(JSON.stringify(a.when), id).toContain('config.control');
    }
  });

  it('keeps the emergency stop reachable, apart, and always allowed while control is on', () => {
    const estop = actions.get('emergency_stop')!;
    expect(estop.confirm).toMatchObject({ destructive: true });
    expect(estop.confirm!.text).toMatch(/needs a firmware restart/);
    // It is drawn on every state a printer can be in, and only the control setting takes it away.
    for (const data of [printing(), paused(), idle()]) {
      for (const control of ['control', 'status']) {
        const applies = actionApplies(publicAction('emergency_stop'), { data, config: { look: 'print', control } });
        expect(applies, `${data.state}/${control}`).toBe(control === 'control');
      }
    }
    // On the Control page it is a red notice of its own, not a section somebody has to open first: the warning and the
    // button are the same line, right under the print buttons and above everything that changes a temperature.
    const control = spec.screens.control;
    const blocks = walkBlocks(control.blocks);
    const index = blocks.findIndex(block => block.type === 'notice'
      && (block as { action?: string }).action === 'emergency_stop');
    expect(index).toBeGreaterThan(0);
    const notice = blocks[index] as Extract<Block, { type: 'notice' }>;
    expect(notice.level).toBe('error');
    expect(notice.actionLabel).toBe('Emergency stop');
    expect(notice.text).toMatch(/firmware restart/);
    expect(notice.when).toEqual({ field: 'config.control', equals: 'control' });
    // Nothing on the page hides it behind a state, a look or a tab: it is not inside a closed section.
    const inSection = control.blocks.some(block => block.type === 'section'
      && walkBlocks((block as Extract<Block, { type: 'section' }>).blocks).includes(notice));
    expect(inSection).toBe(false);
    const buttonsAt = blocks.findIndex(block => block.type === 'buttons');
    expect(index).toBeGreaterThan(buttonsAt);
    expect(blocks.findIndex(block => block.type === 'editor'
      && (block as Extract<Block, { type: 'editor' }>).submits.some(submit => submit.action === 'set_temperature')))
      .toBeGreaterThan(index);
    expect(blocks.findIndex(block => block.type === 'view'
      && String((block as { path?: string }).path).includes('history'))).toBeGreaterThan(index);
    // The menu opens that page, so the stop is one tap from the menu.
    expect(spec.menu.map(entry => entry.screen)).toContain('control');
  });

  it('confirms every destructive action in the plainest words it has', () => {
    expect(actions.get('cancel')!.confirm).toMatchObject({ destructive: true });
    expect(actions.get('cancel')!.confirm!.text).toMatch(/cannot be resumed/);
    expect(actions.get('start')!.confirm!.text).toMatch(/bed is clear and the right filament is loaded/);
    for (const id of ['pause', 'resume', 'emergency_stop', 'firmware_restart', 'delete_file']) {
      expect(actions.get(id)!.confirm, id).toBeDefined();
    }
    expect(actions.get('firmware_restart')).toMatchObject({ disruptive: true });
  });

  it('opens the Files page from the menu and from the idle printer, with the table an agent can read', () => {
    const files = spec.screens.files;
    expect(files.kind).toBe('page');
    expect(files.load).toEqual({ files: { dataset: 'files', args: {} } });
    expect(spec.menu.map(entry => entry.id)).toEqual(['files', 'control', 'updates']);
    const views = files.blocks.filter(block => block.type === 'view') as Extract<Block, { type: 'view' }>[];
    // Two tables, one with the row buttons and one without: a row action is tested against its row alone, so a setting
    // cannot take a single button away (see the test below). Everything else about them is the same.
    expect(views).toHaveLength(2);
    expect(views[0].when).toEqual({ field: 'config.control', equals: 'control' });
    expect(views[1].when).toEqual({ field: 'config.control', notEquals: 'control' });
    const [table, readOnly] = views.map(view => view.view as { type: string; columns: unknown[]; rowActions?: string[];
      bulk?: string[]; filter?: unknown; defaultSort?: unknown });
    expect(readOnly.columns).toEqual(table.columns);
    expect(readOnly.filter).toEqual(table.filter);
    expect(table.type).toBe('table');
    expect(table.rowActions).toEqual(['start', 'download_file', 'delete_file']);
    expect(table.bulk).toEqual(['delete_file']);
    // Downloading only reads, so it stays when control is off.
    expect(readOnly.rowActions).toEqual(['download_file']);
    expect(readOnly.bulk).toBeUndefined();
    // The free space is at the top, and it is the printer's own number.
    const info = files.blocks.find(block => block.type === 'info') as Extract<Block, { type: 'info' }>;
    expect(info.items!.map(item => item.label)).toEqual(['Files', 'Free on the G-code disk', 'Disk used']);
    expect(info.items!.map(item => item.value)).toEqual([
      '{datasets.files.count}', '{datasets.files.diskFreeBytes}', '{datasets.files.diskUsedPct}',
    ]);
    // The upload block sits above the table, and it only appears while control is allowed.
    const upload = files.blocks.find(block => block.type === 'upload') as Extract<Block, { type: 'upload' }>;
    expect(upload).toMatchObject({ action: 'upload_file', accept: '.gcode,.g,.gco', overwrite: 'overwrite' });
    expect(upload.when).toEqual({ field: 'config.control', equals: 'control' });
    // The file transfer itself is a stream action of its own kind (see the upload tests).
    expect(spec.actions.filter(action => (action as { kind?: string }).kind === 'upload').map(a => a.id))
      .toEqual(['upload_file']);
    expect(spec.actions.filter(action => (action as { kind?: string }).kind === 'download').map(a => a.id))
      .toEqual(['download_file', 'thumbnail']);
  });

  it('writes every time as a date the ago format reads, and every length of time as words', () => {
    const files = spec.screens.files;
    const table = (files.blocks.find(block => block.type === 'view') as Extract<Block, { type: 'view' }>).view as
      { columns: { title: string; value: string; format: string; sort?: string }[]; defaultSort?: { column: string; dir: string } };
    const column = (title: string) => table.columns.find(one => one.title === title)!;
    // `ago` reads a date string or a number of milliseconds, and the template gives it a string: a raw epoch number
    // would be shown as it is ("1798791166424"), so the dataset prints an ISO date and the sort uses the number.
    expect(column('Changed')).toMatchObject({ value: '{modified}', format: 'ago', sort: 'modifiedMs' });
    expect(column('Last printed')).toMatchObject({ value: '{lastPrinted}', format: 'ago', sort: 'lastPrintedMs' });
    expect(formatValue('2023-11-14T22:13:20Z', 'ago')).not.toMatch(/^\d+$/);
    expect(formatValue('1798791166424', 'ago')).toBe('1798791166424');
    // A print time and a duration are words from the script ("2h 10m"), never the duration format's "0m".
    expect(column('Print time')).toMatchObject({ value: '{estimatedLabel}', format: 'text' });
    expect(column('Filament')).toMatchObject({ value: '{filamentLabel}', format: 'text' });
    expect(column('Layer')).toMatchObject({ value: '{layerLabel}', format: 'text' });
    expect(table.columns.map(one => one.title)).toEqual([
      'Name', 'Size', 'Changed', 'Print time', 'Filament', 'Slicer', 'Layer', 'Last printed',
    ]);
    // Newest first, as the look asks for.
    expect(table.defaultSort).toEqual({ column: 'Changed', dir: 'desc' });
    const history = (walkBlocks(spec.screens.control.blocks).find(block => block.type === 'view'
      && String((block as { path?: string }).path) === 'datasets.history.jobs') as Extract<Block, { type: 'view' }>).view as
      { columns: { title: string; value: string; format: string }[] };
    expect(history.columns.find(one => one.title === 'Started')).toMatchObject({ value: '{started}', format: 'ago' });
    expect(history.columns.find(one => one.title === 'Duration')).toMatchObject({ value: '{durationLabel}', format: 'text' });
  });

  it('draws the row buttons of the Files table only where a row action can see the setting', () => {
    // `rowButtons` tests an action's `when` against the ROW alone (DeclarativeWidget), never against the screen's
    // context, so `config.control` is undefined there and a `when` naming it would hide the button for everybody. The
    // gate is therefore the table block, which the real evaluation does read with the screen's context.
    const files = spec.screens.files;
    const views = files.blocks.filter(block => block.type === 'view') as Extract<Block, { type: 'view' }>[];
    const withButtons = views.find(view => (view.view as { rowActions?: string[] }).rowActions?.length === 3)!;
    const withoutButtons = views.find(view => (view.view as { rowActions?: string[] }).rowActions?.length === 1)!;
    const row = { path: 'benchy.gcode', printable: true };
    const ctx = { data: idle(), config: { look: 'files', control: 'control' }, datasets: { files: { files: [row] } } };
    const drawn = (view: Extract<Block, { type: 'view' }>, control: string) => {
      const here = { ...ctx, config: { ...ctx.config, control } };
      if (!evalCond(view.when!, here)) return [];
      const table = view.view as { rowActions?: string[] };
      return (table.rowActions ?? []).map(id => publicAction(id)).filter(a => !a.when || evalCond(a.when, row)).map(a => a.id);
    };
    expect(drawn(withButtons, 'control')).toEqual(['start', 'download_file', 'delete_file']);
    expect(drawn(withButtons, 'status')).toEqual([]);
    // Downloading only reads: it is on the read-only table too, and it never carries a setting of its own.
    expect(drawn(withoutButtons, 'control')).toEqual([]);
    expect(drawn(withoutButtons, 'status')).toEqual(['download_file']);
    // So neither action may carry a `when` of its own: it would hide the button for everybody. The table decides, and
    // the script checks the setting and the printer's state again before anything is sent.
    expect(publicAction('start').when).toBeUndefined();
    expect(publicAction('delete_file').when).toBeUndefined();
    expect(publicAction('download_file').when).toBeUndefined();
  });

  it('shows the Control page: state, temperatures with their controls, the print buttons and the history', () => {
    const control = spec.screens.control;
    expect(control.kind).toBe('page');
    expect(Object.keys(control.load).sort()).toEqual(['files', 'history', 'summary']);
    const blocks = walkBlocks(control.blocks);
    // The page is two columns: the camera on the left, and everything to press on the right.
    const columns = blocks.find(block => block.type === 'columns') as Extract<Block, { type: 'columns' }>;
    expect(columns.columns.map(column => column.width)).toEqual([2, 1]);
    const left = columns.columns[0].blocks.map(block => block.type);
    expect(left).toEqual(['camera', 'notice']);
    expect((columns.columns[0].blocks[0] as { mode: string }).mode).toBe('live');
    // The tiles: the state, the progress with its bar and both temperatures; the longer texts are one line below.
    const stats = blocks.filter(block => block.type === 'stat') as Extract<Block, { type: 'stat' }>[];
    expect(stats[0].items.map(tile => tile.label)).toEqual(['State', 'Progress', '{datasets.summary.nozzle.label}', '{datasets.summary.bed.label}']);
    const info = blocks.find(block => block.type === 'info') as Extract<Block, { type: 'info' }>;
    expect(info.items.map(item => item.label)).toEqual(['File', 'Left', 'Layer']);
    expect(stats[0].items[1]).toMatchObject({ value: '{datasets.summary.progressPct}', unit: '%', bar: '{datasets.summary.progressPct}' });
    expect(stats[0].items[2]).toMatchObject({ value: '{datasets.summary.nozzle.temp}', format: 'temp' });
    expect(stats[0].items[3]).toMatchObject({ value: '{datasets.summary.bed.temp}', format: 'temp' });
    // The buttons of the page are the print controls, and the page only offers them while control is allowed.
    const buttons = blocks.filter(block => block.type === 'buttons') as Extract<Block, { type: 'buttons' }>[];
    expect(buttons[0].actions).toEqual(['pause', 'resume', 'cancel']);
    expect(buttons[0].when).toEqual({ field: 'config.control', equals: 'control' });
    expect(buttons.map(block => block.actions).flat()).toContain('firmware_restart');
    // The temperature controls are editors that submit the temperature action with the heater they hold.
    const editors = blocks.filter(block => block.type === 'editor') as Extract<Block, { type: 'editor' }>[];
    expect(editors.length).toBe(2);
    const setTemperature = editors.find(editor => editor.submits.some(submit => submit.action === 'set_temperature'))!;
    const preheat = editors.find(editor => editor.submits.some(submit => submit.action === 'preheat'))!;
    expect(preheat.submits.map(submit => submit.action)).toEqual(['preheat', 'heaters_off']);
    // The heater field is a select filled from the printer's own heaters, never a list this package writes itself.
    expect(setTemperature.fields[0]).toMatchObject({ input: 'select', optionsFrom: { path: 'datasets.summary.heaters', value: 'name' } });
    expect(setTemperature.when).toEqual({ field: 'config.control', equals: 'control' });
    // Preheating is only offered while nothing prints.
    const offered = (state: string, control = 'control') => evalCond(preheat.when!, { config: { control }, datasets: { summary: { state } } });
    expect(['standby', 'complete', 'cancelled'].map(state => offered(state))).toEqual([true, true, true]);
    expect([offered('printing'), offered('paused'), offered('standby', 'status')]).toEqual([false, false, false]);
    const heaters = blocks.filter(block => block.type === 'view')
      .map(block => (block as { path?: string }).path).filter(p => p === 'datasets.summary.heaters');
    expect(heaters).toHaveLength(1);
    const jobs = blocks.filter(block => block.type === 'view')
      .map(block => (block as { path?: string }).path).filter(p => p === 'datasets.history.jobs');
    expect(jobs).toHaveLength(1);
    // Below the columns, over the full width: the upload block and the Files table, then the history and the rest.
    expect(control.blocks.map(block => block.type)).toEqual([
      'notice', 'notice', 'notice', 'columns', 'section', 'upload', 'notice', 'notice', 'view', 'view', 'section', 'section',
    ]);
    // The closed sections hold the kept camera pictures, the history and the leftovers ("More"), so the page stays one screen long.
    const sections = control.blocks.filter(block => block.type === 'section') as Extract<Block, { type: 'section' }>[];
    expect(sections.map(section => section.title)).toEqual(['Pictures of this printer', 'Recent prints', 'More']);
    expect(sections[0].blocks[0]).toMatchObject({ type: 'camera', mode: 'latest', history: true });
    for (const section of sections) expect(section.defaultOpen).toBe(false);
    // Nothing is on the page twice: one live camera, one pause/resume/cancel row, one table of each list.
    expect(blocks.filter(block => block.type === 'camera' && (block as { mode: string }).mode === 'live')).toHaveLength(1);
    expect(blocks.filter(block => block.type === 'buttons' && (block as { actions: string[] }).actions.includes('pause'))).toHaveLength(1);
    // The "Status only" notice is on the page, so nobody wonders why nothing can be pressed.
    const notices = blocks.filter(block => block.type === 'notice') as Extract<Block, { type: 'notice' }>[];
    expect(notices.some(notice => JSON.stringify(notice).includes('Status only'))).toBe(true);
    // Every control of the page reads the setting with the real evaluation, and none of them is offered without it.
    const ctx = { data: idle(), config: { look: 'control', control: 'status' }, datasets: {} };
    const shown = (block: Block, here: Record<string, unknown>) => !('when' in block) || !block.when || evalCond(block.when, here);
    for (const block of [...buttons, ...editors, ...notices.filter(notice => (notice as { action?: string }).action)]) {
      expect(shown(block, ctx), JSON.stringify(block).slice(0, 60)).toBe(false);
      expect(shown(block, { ...ctx, config: { look: 'control', control: 'control' } }),
        JSON.stringify(block).slice(0, 60)).toBe(true);
    }
  });

  it('keeps every control off the Print look, which stays a read-only tile row with its buttons', () => {
    const printLook = spec.view.blocks.filter(block => {
      const when = (block as { when?: { all?: unknown }; field?: string; equals?: unknown }).when;
      return JSON.stringify(when ?? {}).includes('"print"') || !when;
    });
    const kinds = new Set(printLook.map(block => block.type));
    // Only notices, tiles, the bottom line and the one row of buttons: nothing that sets a temperature or a file.
    expect([...kinds].sort()).toEqual(['buttons', 'info', 'notice', 'stat']);
    const buttons = printLook.find(block => block.type === 'buttons') as Extract<Block, { type: 'buttons' }>;
    expect(buttons.actions).toEqual(['pause', 'resume', 'cancel', 'files_open']);
    expect(buttons.hideBelowHeight).toBe('md');
  });
});

describe.skipIf(!hasSh || !hasPython)('the Klipper files and history datasets', () => {
  /** Run one dataset script as Bosun does: the address from the widget, the dataset's output cap in the environment. */
  async function dataset(id: 'files' | 'history', fake: Fake, maxKb = 2048) {
    const run = await runScript(id, { moonraker_url: fake.url }, { BOSUN_MAX_OUTPUT_BYTES: String(maxKb * 1024) });
    expect(run.code, run.stderr).toBe(0);
    return { data: JSON.parse(run.stdout) as Obj, stdout: run.stdout };
  }

  it('lists the files with the slicer\'s own numbers, one request per folder and never one per file', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const { data } = await dataset('files', fake);
    expect(data.available).toBe(true);
    // The plain file list carries no metadata, so the metadata comes from the directory endpoint: one request for the
    // root folder, one for `parts`. Two files, two folders, no request per file and none for the disk usage.
    expect(fake.requests.map(request => request.path)).toEqual([
      '/server/files/directory?path=gcodes&extended=true',
      '/server/files/directory?path=gcodes/parts&extended=true',
    ]);
    const files = data.files as Obj[];
    expect(files.map(file => file.path)).toEqual(['benchy.gcode', 'parts/bracket.gcode']);
    expect(files[0]).toMatchObject({
      path: 'benchy.gcode', sizeBytes: 1048576, slicer: 'PrusaSlicer 2.7.1', estimatedSec: 3600, filamentLabel: '42.5 g',
      estimatedLabel: '1h', modified: '2023-11-14T22:13:20Z', layerLabel: '0.2 mm',
    });
    // The printer's own address never reaches the answer: a viewer reads the list, not where the printer is.
    expect(JSON.stringify(data)).not.toContain(fake.url.replace('http://', ''));
    expect(files[1]).toMatchObject({ path: 'parts/bracket.gcode', estimatedSec: 900, filamentLabel: '8.0 g' });
    expect(data).toMatchObject({ count: 2, shown: 2, diskFreeBytes: 59e9, diskUsedPct: 41 });
  });

  it('walks the subfolders, skips the hidden ones and completes the rest from the plain list', async () => {
    // 61 folders: more than one look reads, so the last one is listed without its metadata, from the plain list.
    const many = Array.from({ length: 61 }, (_, i) => fileEntry(`f${String(i).padStart(2, '0')}/part.gcode`));
    const fake = await startFake(world({ live: { files: [
      fileEntry('top.gcode'), fileEntry('a/b/c/d/e/deep.gcode'), fileEntry('a/b/c/d/e/f/too-deep.gcode'),
      fileEntry('.thumbs/hidden.gcode'), ...many,
    ] } }));
    fakes.push(fake);
    const { data } = await dataset('files', fake);
    const paths = (data.files as Obj[]).map(file => file.path);
    // A folder five levels down is read; the one below it is not walked into, so its file comes from the plain list,
    // without metadata.
    expect(paths).toContain('a/b/c/d/e/deep.gcode');
    expect(paths).toContain('a/b/c/d/e/f/too-deep.gcode');
    const deep = (data.files as Obj[]).find(file => file.path === 'a/b/c/d/e/f/too-deep.gcode')!;
    expect(deep.slicer).toBeUndefined();
    // A hidden folder is never read.
    expect(paths.some(name => String(name).includes('.thumbs'))).toBe(false);
    expect(fake.requests.some(request => request.path.includes('.thumbs'))).toBe(false);
    // Every folder of the walk asked for its metadata, and the walk stopped at its folder budget.
    const walk = fake.requests.filter(request => request.path.includes('/server/files/directory'));
    expect(walk.length).toBeLessThanOrEqual(60);
    for (const request of walk) expect(request.path).toContain('extended=true');
    // The names the walk did not reach still appear, from the plain list, without their metadata.
    expect(paths).toContain('f60/part.gcode');
    expect(data.notice).toMatch(/more folders than Bosun reads/);
  });

  it('shows a subfolder as a path, and drops any name that is a path trick', async () => {
    const fake = await startFake(world({ live: { files: [
      fileEntry('deep/inside/a part.gcode'),
      fileEntry('../printer.cfg'), fileEntry('/etc/passwd'), fileEntry('gcodes/../../x.gcode'),
      fileEntry('ok.gcode'),
    ] } }));
    fakes.push(fake);
    const { data } = await dataset('files', fake);
    expect((data.files as Obj[]).map(file => file.path)).toEqual(['deep/inside/a part.gcode', 'ok.gcode']);
    expect(data.count).toBe(2);
  });

  it('stops at 2000 files and says how many there are, in an answer that stays inside its cap', async () => {
    const many = Array.from({ length: 2500 }, (_, i) => fileEntry(`part-${String(i).padStart(5, '0')}.gcode`, {
      estimated_time: 1000 + i, filament_weight_total: 5.5,
    }));
    const fake = await startFake(world({ live: { files: many } }));
    fakes.push(fake);
    const { data, stdout } = await dataset('files', fake, 2048);
    expect(data.count).toBe(2500);
    expect(data).toMatchObject({ truncated: 1, shown: 2000 });
    expect((data.files as Obj[]).length).toBe(2000);
    expect(data.notice).toMatch(/2500 print files; 2000 are shown/);
    expect(Buffer.byteLength(stdout, 'utf8')).toBeLessThanOrEqual(2048 * 1024);
  }, 60_000);

  it('says the files cannot be read when Moonraker hides them, with the printer\'s own sentence', async () => {
    const fake = await startFake(world({ over: {
      '/server/files/list': { status: 403 }, '/server/files/directory': { status: 403 } } }));
    fakes.push(fake);
    const { data } = await dataset('files', fake);
    expect(data.available).toBe(false);
    expect(String(data.notice)).toMatch(/403/);
    expect(data.files).toBeUndefined();
  });

  it('lists the last twenty prints with their result, duration and filament', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const { data } = await dataset('history', fake);
    expect(fake.requests.map(request => new URL(request.path, 'http://127.0.0.1').pathname))
      .toEqual(['/server/history/list']);
    expect(fake.requests[0].path).toContain('limit=20');
    const jobs = data.jobs as Obj[];
    expect(jobs.map(job => job.file)).toEqual(['benchy.gcode', 'parts/bracket.gcode']);
    expect(jobs[0]).toMatchObject({ file: 'benchy.gcode', status: 'completed', statusLabel: 'Completed',
      durationSec: 3600, durationLabel: '1h', filamentLabel: '4200 mm', started: '2023-11-14T22:13:20Z' });
    expect(jobs[1]).toMatchObject({ file: 'parts/bracket.gcode', status: 'cancelled' });
    expect(data.available).toBe(true);
  });

  it('says the history cannot be read when the component is missing', async () => {
    const fake = await startFake(world({ over: { '/server/history/list': { status: 404 } } }));
    fakes.push(fake);
    const { data } = await dataset('history', fake);
    expect(data.available).toBe(false);
    expect(data.jobs).toBeUndefined();
    expect(String(data.notice)).toMatch(/history/i);
  });

  it('takes the printer address from the widget settings for both datasets', () => {
    for (const id of ['files', 'history']) {
      const datasetSpec = (raw.widgets[0].spec.datasets as Record<string, { args?: Obj }>)[id];
      expect(datasetSpec.args, id).toEqual({ moonraker_url: 'config.moonraker_url' });
    }
  });
});

describe.skipIf(!hasSh || !hasPython)('the Klipper control', () => {
  const manifest = validateManifest(raw);
  if (!manifest.ok) throw new Error(manifest.error);
  const spec = raw.widgets[0].spec as {
    scripts: Record<string, { params: Record<string, unknown>; include: Record<string, string[]> }>;
    actions: { id: string; permission?: string; kind?: string; params?: Record<string, unknown>; when?: unknown;
      variants?: { script: string; args: Record<string, string> }[] }[];
    view: { blocks: Block[] };
    screens: Record<string, { kind: string; load: Record<string, unknown>; blocks: Block[] }>;
    menu: { id: string; screen: string }[];
    datasets: Record<string, { script: string; permission: string; args?: Record<string, string> }>;
  };

  /** A fake printer a test steers, closed after it. */
  async function printer(live: Partial<Live> = {}, objects?: string[]): Promise<Fake> {
    const one = await startFake(world({ live, ...(objects ? { objects } : {}) }));
    fakes.push(one);
    return one;
  }

  /** The objects a printer with a `heater_generic` chamber and a filament sensor reports. */
  const WITH_CHAMBER = [...DEFAULT_OBJECTS, 'heater_generic chamber'];
  const chamberStatus = { 'heater_generic chamber': { temperature: 30.1, target: 0 } };

  /** The parameters the runtime hands a control script for one widget: its own address and its own control setting. */
  const widgetParams = (url: string | null, control: string | null, more: Record<string, string> = {}) =>
    ({ moonraker_url: url ?? '', control: control ?? '', ...more });

  /** Run one control script and read the one JSON line it prints. */
  async function run(script: string, params: Record<string, string>) {
    const result = await runScript(script, params);
    const stdout = result.stdout.trim();
    const lines = stdout ? stdout.split('\n') : [];
    const answer = lines.length
      ? JSON.parse(lines[lines.length - 1]) as { ok: boolean; confirmed: boolean; message: string; error?: string }
      : null;
    return { code: result.code, stderr: result.stderr, answer, stdout: result.stdout };
  }

  /** The writes a fake printer saw: every request that is not a read. */
  const writes = (fake: Fake) => fake.requests.filter(request => request.method !== 'GET');
  const endpoints = (fake: Fake) => writes(fake).map(request => new URL(request.path, 'http://127.0.0.1').pathname);
  const sentScript = (request: Req) => new URL(request.path, 'http://127.0.0.1').searchParams.get('script');

  /** Every control script with parameters that would otherwise be valid, so only the setting refuses it. */
  const everyAction: [string, Record<string, string>][] = [
    ['start', { file: 'benchy.gcode' }],
    ['command', { command: 'pause' }],
    ['temperature', { heater: 'extruder', target: '200' }],
    ['preheat', { preset: 'pla' }],
    ['delete_file', { file: 'benchy.gcode' }],
  ];

  it('refuses every action on the server when the widget is set to status only, before it touches the printer', async () => {
    for (const [script, params] of everyAction) {
      for (const control of ['status', '', 'Status', 'control ', '1', 'allow']) {
        const fake = await printer({ printState: 'standby' });
        const { code, answer } = await run(script, widgetParams(fake.url, control, params));
        const where = `${script} with "${control}"`;
        expect(answer, where).not.toBeNull();
        expect(answer!.ok, where).toBe(false);
        expect(answer!.error, where).toMatch(/Status only/);
        expect(code, where).toBe(1);
        // Nothing at all reaches the printer: the refusal happens before the first read.
        expect(fake.requests, where).toEqual([]);
      }
    }
  }, 60_000);

  it('refuses a call that carries no control setting at all, instead of failing on it', async () => {
    // The setting is what a REST or MCP caller never sends: a missing parameter must read as "status only", not as a
    // traceback. `gate` reads both parameters with a default for exactly this reason.
    for (const [script, params] of everyAction) {
      const bare = await run(script, { moonraker_url: (await printer({ printState: 'standby' })).url, ...params });
      expect(bare.code, script).toBe(1);
      expect(bare.answer!.ok, script).toBe(false);
      expect(bare.answer!.error, script).toMatch(/Status only/);
      expect(bare.stderr, script).not.toMatch(/KeyError|Traceback/);
      const noAddress = await run(script, { control: 'control', ...params });
      expect(noAddress.answer!.ok, script).toBe(false);
      expect(noAddress.answer!.error, script).toMatch(/needs the settings of a Klipper widget/);
      expect(noAddress.stderr, script).not.toMatch(/KeyError|Traceback/);
    }
  }, 120_000);

  it('refuses when the widget\'s settings are not there, and says why', async () => {
    for (const [script, params] of everyAction) {
      const none = await run(script, widgetParams(null, 'control', params));
      expect(none.answer!.ok, script).toBe(false);
      expect(none.answer!.error, script).toMatch(/needs the settings of a Klipper widget/);
      // An address a caller could plant is not a widget setting either.
      const bogus = await run(script, widgetParams('http://printer/../evil', 'control', params));
      expect(bogus.answer!.ok, script).toBe(false);
      expect(bogus.answer!.error, script).toMatch(/address/i);
    }
  }, 60_000);

  it('takes the printer from the widget\'s settings, never from the caller', async () => {
    const mine = await printer({ printState: 'standby' });
    const theirs = await printer({ printState: 'standby' });
    const action = spec.actions.find(a => a.id === 'start')!;
    // What the runtime does with a REST or MCP call that carries an address of its own: the variant's setting wins.
    const args = resolveScriptArgs(action.variants![0], spec.scripts.start as never, {
      config: { moonraker_url: mine.url, control: 'control' },
      param: { moonraker_url: theirs.url, control: 'control', file: 'benchy.gcode' },
    }) as unknown as Record<string, string>;
    expect(args.moonraker_url).toBe(mine.url);
    expect(args.control).toBe('control');
    const result = await run('start', args);
    expect(result.answer!.ok, result.stdout).toBe(true);
    expect(theirs.requests, 'the caller\'s printer was never asked').toEqual([]);
    expect(endpoints(mine)).toEqual(['/printer/print/start']);
    // And the same call with the widget set to status only refuses, whatever the caller asks for.
    const refused = resolveScriptArgs(action.variants![0], spec.scripts.start as never, {
      config: { moonraker_url: mine.url, control: 'status' },
      param: { moonraker_url: theirs.url, control: 'control', file: 'benchy.gcode' },
    }) as unknown as Record<string, string>;
    expect(refused.control).toBe('status');
  }, 60_000);

  it('starts a listed file, and only a listed file', async () => {
    const fake = await printer({ printState: 'standby' });
    const ok = await run('start', widgetParams(fake.url, 'control', { file: 'parts/bracket.gcode' }));
    expect(ok.answer, ok.stdout).toMatchObject({ ok: true, confirmed: true });
    expect(ok.answer!.message).toContain('parts/bracket.gcode');
    expect(endpoints(fake)).toEqual(['/printer/print/start']);
    expect(new URL(writes(fake)[0].path, 'http://127.0.0.1').searchParams.get('filename')).toBe('parts/bracket.gcode');
    // A read always comes first: the state, the object list and the print are read before anything is sent.
    expect(fake.requests[0].method).toBe('GET');
  }, 60_000);

  it('refuses a file name the printer does not list, including every kind of injection', async () => {
    const hostile = ['missing.gcode', 'benchy.gcode\nM112', 'benchy.gcode; M112', 'benchy.gcode M112',
      'benchy.gcode"', '"benchy.gcode"', '../benchy.gcode', 'parts/../../benchy.gcode', '/gcodes/benchy.gcode',
      'GCodes/benchy.gcode', 'benchy.gcode%00', 'PRINT_START', 'benchy.gcode\r\nM112'];
    for (const file of hostile) {
      const fake = await printer({ printState: 'standby' });
      const { answer } = await run('start', widgetParams(fake.url, 'control', { file }));
      expect(answer!.ok, file).toBe(false);
      expect(answer!.error, file).toMatch(/not one of the files Moonraker lists/);
      expect(writes(fake), file).toEqual([]);
    }
  }, 60_000);

  it('accepts the names a printer really holds: spaces, #, %, ? and unicode', async () => {
    const names = ['my part.gcode', 'a#b.gcode', '50%.gcode', 'why?.gcode', 'pr\u00e4zise \u00fcbung.gcode',
      'parts/with space/bracket.gcode'];
    for (const name of names) {
      const fake = await printer({ printState: 'standby', files: [fileEntry(name)] });
      const { answer } = await run('start', widgetParams(fake.url, 'control', { file: name }));
      expect(answer!.ok, `${name}: ${answer?.error ?? undefined}`).toBe(true);
      expect(new URL(writes(fake)[0].path, 'http://127.0.0.1').searchParams.get('filename'), name).toBe(name);
    }
  }, 60_000);

  it('refuses to start when the printer is not in a state a print can start from', async () => {
    const cases: [Partial<Live>, RegExp][] = [
      [{ printState: 'printing', filename: 'benchy.gcode' }, /already printing/],
      [{ printState: 'paused', filename: 'benchy.gcode' }, /already paused/],
      [{ printState: 'standby', idle: 'Printing' }, /running commands/],
      [{ klippy: 'shutdown' }, /Klipper is not ready/],
      [{ klippy: 'startup' }, /Klipper is not ready/],
      [{ connected: false }, /Klipper is not connected/],
    ];
    for (const [live, expected] of cases) {
      const fake = await printer({ printState: 'standby', ...live });
      const { answer } = await run('start', widgetParams(fake.url, 'control', { file: 'benchy.gcode' }));
      expect(answer!.ok, JSON.stringify(live)).toBe(false);
      expect(answer!.error, JSON.stringify(live)).toMatch(expected);
      expect(writes(fake), JSON.stringify(live)).toEqual([]);
    }
  }, 60_000);

  it('starts a new print from a failed one, which Klipper allows once it is ready', async () => {
    const fake = await printer({ printState: 'error', filename: 'old.gcode' });
    const { answer } = await run('start', widgetParams(fake.url, 'control', { file: 'benchy.gcode' }));
    expect(answer, answer?.error).toMatchObject({ ok: true, confirmed: true });
    expect(endpoints(fake)).toEqual(['/printer/print/start']);
  }, 60_000);

  it('refuses to start when an enabled filament sensor reports no filament', async () => {
    const objects = [...DEFAULT_OBJECTS, 'filament_switch_sensor runout'];
    const out = await startFake(world({ objects, live: { printState: 'standby', connected: true,
      extra: { 'filament_switch_sensor runout': { filament_detected: false, enabled: true } } } }));
    fakes.push(out);
    const { answer } = await run('start', widgetParams(out.url, 'control', { file: 'benchy.gcode' }));
    expect(answer!.ok).toBe(false);
    expect(answer!.error).toMatch(/filament sensor reports no filament \(Runout\)/);
    expect(writes(out)).toEqual([]);
    // The same sensor turned off does not block a print.
    const off = await startFake(world({ objects, live: { printState: 'standby', connected: true,
      extra: { 'filament_switch_sensor runout': { filament_detected: false, enabled: false } } } }));
    fakes.push(off);
    const allowed = await run('start', widgetParams(off.url, 'control', { file: 'benchy.gcode' }));
    expect(allowed.answer!.ok, allowed.stdout).toBe(true);
  }, 60_000);

  it('pauses, resumes and cancels only the state each fits, one request each', async () => {
    const cases: [string, Partial<Live>, string | null, RegExp][] = [
      ['pause', { printState: 'printing' }, '/printer/print/pause', /Paused benchy\.gcode/],
      ['pause', { printState: 'paused' }, null, /not printing/],
      ['pause', { printState: 'standby' }, null, /not printing/],
      ['resume', { printState: 'paused' }, '/printer/print/resume', /Resumed benchy\.gcode/],
      ['resume', { printState: 'printing' }, null, /not paused/],
      ['cancel', { printState: 'printing' }, '/printer/print/cancel', /Cancelled benchy\.gcode/],
      ['cancel', { printState: 'paused' }, '/printer/print/cancel', /Cancelled/],
      ['cancel', { printState: 'standby' }, null, /Nothing is printing/],
      ['cancel', { printState: 'cancelled' }, null, /Nothing is printing/],
    ];
    for (const [command, live, endpoint, expected] of cases) {
      const fake = await printer({ printState: 'printing', filename: 'benchy.gcode', ...live });
      const { answer } = await run('command', widgetParams(fake.url, 'control', { command }));
      const where = `${command} in ${live.printState}`;
      if (endpoint) {
        expect(answer!.ok, where).toBe(true);
        expect(answer!.message, where).toMatch(expected);
        expect(endpoints(fake), where).toEqual([endpoint]);
      } else {
        expect(answer!.ok, where).toBe(false);
        expect(answer!.error, where).toMatch(expected);
        expect(writes(fake), where).toEqual([]);
      }
      // The printer was read before anything was sent.
      expect(fake.requests[0].method, where).toBe('GET');
    }
  }, 60_000);

  it('stops the printer at once, whatever it is doing, and polls for the shutdown', async () => {
    const fake = await printer({ printState: 'printing', filename: 'benchy.gcode' });
    const { answer } = await run('command', widgetParams(fake.url, 'control', { command: 'emergency_stop' }));
    expect(answer, fake.requests.map(request => request.path).join(' ')).toMatchObject({ ok: true, confirmed: true });
    expect(answer!.message).toMatch(/Klipper is now in shutdown/);
    expect(answer!.message).toMatch(/needs a firmware restart/);
    expect(endpoints(fake)).toEqual(['/printer/emergency_stop']);
    // Not one G-code line: the printer's own emergency stop endpoint does it.
    expect(fake.requests.some(request => request.path.includes('/printer/gcode'))).toBe(false);
    // A printer already shut down takes one too: it is the button a person presses when everything else is wrong.
    const down = await printer({ klippy: 'shutdown', printState: 'error' });
    const again = await run('command', widgetParams(down.url, 'control', { command: 'emergency_stop' }));
    expect(again.answer!.ok).toBe(true);
    expect(endpoints(down)).toEqual(['/printer/emergency_stop']);
  }, 60_000);

  it('restarts the firmware only when a print would not be thrown away', async () => {
    const idle = await printer({ printState: 'standby' });
    const ok = await run('command', widgetParams(idle.url, 'control', { command: 'firmware_restart' }));
    expect(ok.answer!.ok, ok.stdout).toBe(true);
    expect(endpoints(idle)).toEqual(['/printer/firmware_restart']);
    const shutdown = await printer({ klippy: 'shutdown', printState: 'error' });
    const again = await run('command', widgetParams(shutdown.url, 'control', { command: 'firmware_restart' }));
    expect(again.answer!.ok, again.stdout).toBe(true);
    for (const live of [{ printState: 'printing' }, { printState: 'paused' },
      { printState: 'standby', idle: 'Printing' }, { klippy: 'startup' }]) {
      const fake = await printer({ printState: 'standby', ...live });
      const { answer } = await run('command', widgetParams(fake.url, 'control', { command: 'firmware_restart' }));
      expect(answer!.ok, JSON.stringify(live)).toBe(false);
      expect(writes(fake), JSON.stringify(live)).toEqual([]);
    }
  }, 60_000);

  it('sends one fixed G-code line for a temperature, and nothing a caller wrote', async () => {
    const fake = await printer({ printState: 'standby', targets: { extruder: 0, heater_bed: 0 } });
    const { answer } = await run('temperature', widgetParams(fake.url, 'control', { heater: 'extruder', target: '200' }));
    expect(answer, answer?.error ?? undefined).toMatchObject({ ok: true, confirmed: true });
    expect(endpoints(fake)).toEqual(['/printer/gcode/script']);
    expect(sentScript(writes(fake)[0])).toBe('SET_HEATER_TEMPERATURE HEATER=extruder TARGET=200');
    expect(fake.requests.some(request => request.path.includes('configfile=settings'))).toBe(true);
    // Every heater the printer reports can be set, by the name the widget shows it.
    const bed = await printer({ printState: 'standby' });
    const bedAnswer = await run('temperature', widgetParams(bed.url, 'control', { heater: 'bed', target: '60' }));
    expect(bedAnswer.answer!.ok, bedAnswer.stdout).toBe(true);
    expect(sentScript(writes(bed)[0])).toBe('SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=60');
  }, 60_000);

  it('refuses a temperature a caller writes into the heater name, the number or a macro name', async () => {
    const heaters = ['extruder\nM112', 'extruder; M112', 'extruder M112', 'PRINT_START', 'extruder"', 'heater_bed;',
      'M104 S300', 'G28', '/extruder', '../extruder', 'heater_generic chamber; M112'];
    for (const heater of heaters) {
      const fake = await printer({ printState: 'standby' });
      const { answer } = await run('temperature', widgetParams(fake.url, 'control', { heater, target: '200' }));
      expect(answer!.ok, heater).toBe(false);
      expect(writes(fake), heater).toEqual([]);
    }
    // The number is a number: text, a second command and an out-of-range target are refused before anything is sent.
    for (const target of ['abc', '200; M112', '200 M104 S300', '-5', '1000', '1e9', '200\nM112']) {
      const fake = await printer({ printState: 'standby' });
      const { answer } = await run('temperature', widgetParams(fake.url, 'control', { heater: 'extruder', target }));
      expect(answer!.ok, target).toBe(false);
      expect(writes(fake), target).toEqual([]);
    }
  }, 60_000);

  it('never heats above the heater\'s own max_temp, and never cools during a print', async () => {
    const above = await printer({ printState: 'standby' });
    const hot = await run('temperature', widgetParams(above.url, 'control', { heater: 'extruder', target: '301' }));
    expect(hot.answer!.ok).toBe(false);
    expect(hot.answer!.error).toMatch(/not allowed above 300 \u00b0C/);
    expect(writes(above)).toEqual([]);
    const chamber = await printer({ printState: 'standby', extra: chamberStatus }, WITH_CHAMBER);
    const tooHot = await run('temperature', widgetParams(chamber.url, 'control', { heater: 'chamber', target: '80' }));
    expect(tooHot.answer!.error).toMatch(/not allowed above 70 \u00b0C/);
    // During a print: raising is fine, lowering and turning off are not.
    const printing = await printer({ printState: 'printing', filename: 'benchy.gcode',
      targets: { extruder: 210, heater_bed: 60 } });
    const up = await run('temperature', widgetParams(printing.url, 'control', { heater: 'extruder', target: '220' }));
    expect(up.answer!.ok, up.stdout).toBe(true);
    for (const target of ['200', '0']) {
      const fake = await printer({ printState: 'printing', filename: 'benchy.gcode',
        targets: { extruder: 210, heater_bed: 60 } });
      const { answer } = await run('temperature', widgetParams(fake.url, 'control', { heater: 'extruder', target }));
      expect(answer!.ok, target).toBe(false);
      expect(answer!.error, target).toMatch(/does not lower or turn off a heater during a print/);
      expect(writes(fake), target).toEqual([]);
    }
  }, 60_000);

  it('turns every heater off, but never during a print', async () => {
    const fake = await printer({ printState: 'standby', targets: { extruder: 200, heater_bed: 60 } });
    const { answer } = await run('temperature', widgetParams(fake.url, 'control', { heater: '', target: '0' }));
    expect(answer, answer?.error ?? undefined).toMatchObject({ ok: true });
    expect(answer!.message).toMatch(/Heaters off: Nozzle, Bed/);
    expect(writes(fake).map(sentScript)).toEqual(['SET_HEATER_TEMPERATURE HEATER=extruder TARGET=0',
      'SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=0']);
    const printing = await printer({ printState: 'printing', filename: 'benchy.gcode' });
    const refused = await run('temperature', widgetParams(printing.url, 'control', { heater: '', target: '0' }));
    expect(refused.answer!.ok).toBe(false);
    expect(refused.answer!.error).toMatch(/turning them off would end it/);
    expect(writes(printing)).toEqual([]);
  }, 60_000);

  it('preheats from the widget\'s own presets, and refuses a preset it does not have', async () => {
    const fake = await printer({ printState: 'standby', targets: { extruder: 0, heater_bed: 0 } });
    const { answer } = await run('preheat', widgetParams(fake.url, 'control',
      { preset: 'petg', petg_nozzle: '235', petg_bed: '80' }));
    expect(answer, answer?.error ?? undefined).toMatchObject({ ok: true });
    expect(writes(fake).map(sentScript)).toEqual(['SET_HEATER_TEMPERATURE HEATER=extruder TARGET=235',
      'SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=80']);
    for (const preset of ['nylon', '../pla', 'PLA', 'pla; M112']) {
      const none = await printer({ printState: 'standby' });
      const refused = await run('preheat', widgetParams(none.url, 'control', { preset }));
      expect(refused.answer!.ok, preset).toBe(false);
      expect(writes(none), preset).toEqual([]);
    }
    // A preset whose target is above the heater's own limit is refused before the first line.
    const hot = await printer({ printState: 'standby' });
    const tooHot = await run('preheat', widgetParams(hot.url, 'control',
      { preset: 'abs', abs_nozzle: '320', abs_bed: '100' }));
    expect(tooHot.answer!.ok).toBe(false);
    expect(tooHot.answer!.error).toMatch(/not allowed above 300 \u00b0C/);
    expect(writes(hot)).toEqual([]);
  }, 60_000);

  it('deletes only a file the printer lists, and never the print that is running', async () => {
    const fake = await printer({ printState: 'printing', filename: 'benchy.gcode' });
    const running = await run('delete_file', widgetParams(fake.url, 'control', { file: 'benchy.gcode' }));
    expect(running.answer!.ok).toBe(false);
    expect(running.answer!.error).toMatch(/is the print that is printing/);
    expect(writes(fake)).toEqual([]);
    const other = await run('delete_file', widgetParams(fake.url, 'control', { file: 'parts/bracket.gcode' }));
    expect(other.answer, other.stdout).toMatchObject({ ok: true });
    expect(endpoints(fake)).toEqual(['/server/files/gcodes/parts/bracket.gcode']);
    expect(writes(fake)[0].method).toBe('DELETE');
    for (const file of ['missing.gcode', '../printer.cfg', 'parts/../../benchy.gcode']) {
      const none = await printer({ printState: 'standby' });
      const refused = await run('delete_file', widgetParams(none.url, 'control', { file }));
      expect(refused.answer!.ok, file).toBe(false);
      expect(writes(none), file).toEqual([]);
    }
  }, 60_000);

  it("deletes several files one at a time, as the table's bulk run does, and refuses the one that is not listed",
    async () => {
      // A bulk run in the browser sends one request per selected row through the same script, so each name is checked
      // against the printer's own list on its own and one bad name does not delete the others by accident.
      const fake = await printer({ printState: 'standby' });
      for (const file of ['benchy.gcode', 'parts/bracket.gcode']) {
        const { answer } = await run('delete_file', widgetParams(fake.url, 'control', { file }));
        expect(answer, file).toMatchObject({ ok: true });
      }
      expect(endpoints(fake)).toEqual([
        '/server/files/gcodes/benchy.gcode', '/server/files/gcodes/parts/bracket.gcode',
      ]);
      expect(writes(fake).map(write => write.method)).toEqual(['DELETE', 'DELETE']);
      // A second row naming a file the printer no longer has (or never had) refuses on its own, and sends nothing.
      for (const file of ['benchy.gcode', 'gone.gcode']) {
        const bad = await run('delete_file', widgetParams(fake.url, 'control', { file }));
        expect(bad.answer!.ok, file).toBe(false);
      }
      expect(writes(fake)).toHaveLength(2);
    }, 60_000);

  it('reports a refused write with the printer\'s own sentence, and sends nothing twice', async () => {
    const fake = await printer({ printState: 'printing', refuse: {
      '/printer/print/pause': { status: 400, message: 'Cannot pause, the printer is not printing' },
    } });
    const { answer } = await run('command', widgetParams(fake.url, 'control', { command: 'pause' }));
    expect(answer!.ok).toBe(false);
    expect(answer!.error).toContain('Cannot pause, the printer is not printing');
    expect(endpoints(fake)).toEqual(['/printer/print/pause']);
  }, 60_000);

  it('says "sent, but not confirmed" when the printer never reports the state, and never sends it again', async () => {
    // The pause arrives but its answer is lost: the print does pause, so the poll sees it and Bosun says what it saw.
    const lost = await printer({ printState: 'printing', filename: 'benchy.gcode',
      targets: { extruder: 210, heater_bed: 60 }, hang: ['/printer/print/pause'] });
    const stopped = await run('command', widgetParams(lost.url, 'control', { command: 'pause' }));
    expect(endpoints(lost), 'one request only').toEqual(['/printer/print/pause']);
    // A timeout with the printer at temperature is not a heating queue: Bosun cannot tell what happened, and says so.
    expect(stopped.answer!.ok, stopped.stdout).toBe(false);
    expect(stopped.answer!.error).toMatch(/did not answer in time/);
    expect(stopped.answer!.error).toMatch(/did not send it a second time/);
  }, 60_000);

  it('says a pause or a cancel waits while the print heats up, instead of claiming it is done', async () => {
    // Klipper runs M109/M190 as one long step and queues every command behind it: the write arrives, the answer does
    // not come back, and the print keeps printing for a while. The answer must not say "paused".
    for (const command of ['pause', 'cancel']) {
      const heating = await printer({ printState: 'printing', filename: 'benchy.gcode',
        targets: { extruder: 250, heater_bed: 60 }, hang: [`/printer/print/${command}`] });
      const started = Date.now();
      const { answer } = await run('command', widgetParams(heating.url, 'control', { command }));
      expect(answer!.ok, command).toBe(true);
      expect(answer!.confirmed, command).toBe(false);
      expect(answer!.message, command).toMatch(/still heating up and carries it out when that step ends/);
      expect(answer!.message, command).toMatch(/emergency stop/);
      expect(answer!.message, command).not.toMatch(/Paused|Cancelled/);
      // The short timeout means the answer comes back quickly instead of after the whole poll budget.
      expect(Date.now() - started, command).toBeLessThan(15_000);
      // One write, never a second one.
      expect(endpoints(heating), command).toEqual([`/printer/print/${command}`]);
    }
  }, 60_000);

  it('refuses a temperature change while the print is heating up', async () => {
    // Just started: printing, and the start commands have not set a nozzle target yet.
    const fresh = await printer({ printState: 'printing', filename: 'benchy.gcode', targets: { extruder: 0, heater_bed: 0 } });
    const early = await run('temperature', widgetParams(fresh.url, 'control', { heater: 'bed', target: '40' }));
    expect(early.answer!.error).toMatch(/heating up for the print/);
    expect(endpoints(fresh)).toEqual([]);
    const heating = await printer({ printState: 'printing', filename: 'benchy.gcode',
      targets: { extruder: 250, heater_bed: 60 } });
    for (const params of [{ heater: 'extruder', target: '260' }, { heater: 'extruder', target: '200' }]) {
      const { answer } = await run('temperature', widgetParams(heating.url, 'control', params));
      expect(answer!.ok, JSON.stringify(params)).toBe(false);
      expect(answer!.error).toMatch(/heating up for the print; try again when it prints/);
    }
    const preheat = await run('preheat', widgetParams(heating.url, 'control',
      { preset: 'pla', pla_nozzle: '200', pla_bed: '60' }));
    expect(preheat.answer!.ok).toBe(false);
    expect(preheat.answer!.error).toMatch(/heating up for the print/);
    expect(writes(heating), 'nothing was sent').toEqual([]);
  }, 60_000);

  it('reads the printer before every action and never sends a request it was not asked to', async () => {
    const allowed = new Set(['GET:/server/info', 'GET:/printer/info', 'GET:/printer/objects/list',
      'GET:/printer/objects/query', 'GET:/server/files/list', 'POST:/printer/print/pause']);
    const fake = await printer({ printState: 'printing', filename: 'benchy.gcode' });
    const { answer } = await run('command', widgetParams(fake.url, 'control', { command: 'pause' }));
    expect(answer!.ok, answer!.message).toBe(true);
    for (const request of fake.requests) {
      const pathname = new URL(request.path, 'http://127.0.0.1').pathname;
      expect(allowed, `${request.method} ${pathname}`).toContain(`${request.method}:${pathname}`);
    }
  }, 60_000);

  it('keeps redirects, proxies and oversized answers out of the way of a write', async () => {
    const text = composed('command');
    expect(text).toContain('ProxyHandler({})');
    expect(text).toContain('HTTPRedirectHandler');
    expect(text).toContain('MAX_ANSWER_BYTES = 1024 * 1024');
    expect(text).toContain('REQUEST_TIMEOUT = 4.0');
    // The control program never follows an answer to another address.
    const fake = await startFake(world({ live: { printState: 'printing', filename: 'benchy.gcode' },
      over: { '/printer/objects/query': { status: 302, location: 'http://127.0.0.1:1/elsewhere' } } }));
    fakes.push(fake);
    const { answer } = await run('command', widgetParams(fake.url, 'control', { command: 'pause' }));
    expect(answer!.ok).toBe(false);
    expect(answer!.error).toMatch(/redirect/i);
    expect(writes(fake)).toEqual([]);
  }, 60_000);
});

describe.skipIf(!hasSh || !hasPython)('the Klipper busy guard', () => {
  /** The status of a printer that is idle and cold: nothing to protect. */
  const idleStatus = (over: Obj = {}): Obj => {
    const status = printingStatus({ filename: '', state: 'standby', print_duration: 0, total_duration: 0, ...over });
    (status as Obj).virtual_sdcard = { path: '', progress: 0, is_active: false };
    (status as Obj).extruder = { temperature: 22.1, target: 0 };
    (status as Obj).heater_bed = { temperature: 21.4, target: 0 };
    return status;
  };

  /** Run the guard script against one fake Moonraker: its single JSON line, and the requests the fake saw. */
  async function askBusy(one: World, params: Record<string, string> = {}) {
    const fake = await startFake(one);
    fakes.push(fake);
    const run = await runScript('guard', { moonraker_url: fake.url, ...params });
    expect(run.code, run.stderr).toBe(0);
    const lines = run.stdout.trim().split('\n');
    expect(lines, run.stdout).toHaveLength(1);
    const answer = JSON.parse(lines[0]) as { busy: boolean | null; label: string; reason: string };
    expect(Object.keys(answer).sort()).toEqual(['busy', 'label', 'reason']);
    expect(answer.reason.length, run.stdout).toBeGreaterThan(0);
    expectAllowed(fake.requests, 4);
    return { answer, requests: fake.requests };
  }

  /** The same script, asked the way Bosun asks it: through `askGuard`, with the host run pointed at this machine. */
  async function askThroughBosun(url: string, title = '') {
    const spec = raw.widgets[0].spec as { guard: GuardSpec; scripts: Record<string, ScriptSpec> };
    hostRun.answer = async args => {
      const run = await runScript('guard', args as Record<string, string>);
      return { exitCode: run.code ?? 1, stdout: run.stdout, stderr: run.stderr, timedOut: false };
    };
    const instance = {
      state: 'ask', widgetType: 'klipper', displayName: 'Klipper printer', instanceId: 'w1',
      config: { moonraker_url: url, title },
      guard: spec.guard, loaded: { type: 'klipper', packageId: 'klipper', spec, network: [], credentials: [] },
      script: spec.scripts.guard, args: { moonraker_url: url, ...(title ? { title } : {}) }, platform: 'linux',
    } as unknown as ActiveGuard;
    try {
      return await askGuard('srv-1', instance);
    } finally {
      hostRun.answer = null;
    }
  }

  it('is free on an idle, cold printer, and says so in three requests', async () => {
    const { answer, requests } = await askBusy(world({ status: idleStatus() }));
    expect(answer.busy).toBe(false);
    expect(answer.label).toBe('Klipper printer');
    expect(answer.reason).toContain('no print is running and no heater is on');
    expect(requests.map(r => new URL(r.path, 'http://127.0.0.1').pathname))
      .toEqual(['/server/info', '/printer/objects/list', '/printer/objects/query']);
  });

  it('is busy while a print runs, and says what is left', async () => {
    const { answer } = await askBusy(world());
    expect(answer.busy).toBe(true);
    // 42 % after 600 s: about 829 s left, from the progress (the slicer's estimate is not read here).
    expect(answer.reason).toBe('printing benchy.gcode, 42%, about 14 min left');
  });

  it('leaves out what it does not know instead of guessing it', async () => {
    const status = printingStatus({ filename: '' });
    delete (status as Obj).virtual_sdcard;
    const { answer } = await askBusy(world({ status }));
    expect(answer.busy).toBe(true);
    expect(answer.reason).toBe('a print is running');
  });

  it('is busy while a print is paused', async () => {
    const { answer } = await askBusy(world({ status: printingStatus({ state: 'paused' }) }));
    expect(answer.busy).toBe(true);
    expect(answer.reason).toBe('a print is paused: benchy.gcode, 42%');
  });

  it('is busy when the printer is running commands (a calibration, a macro or a manual move)', async () => {
    const status = idleStatus();
    (status as Obj).idle_timeout = { state: 'Printing', printing_time: 12 };
    const { answer } = await askBusy(world({ status }));
    expect(answer.busy).toBe(true);
    expect(answer.reason).toContain('the printer is running commands');
  });

  it('is busy when a heater has a target, because cutting power to a hot nozzle can clog it', async () => {
    const status = idleStatus();
    (status as Obj).extruder = { temperature: 200.4, target: 200 };
    const { answer } = await askBusy(world({ status }));
    expect(answer.busy).toBe(true);
    expect(answer.reason).toBe('a heater is on (Nozzle 200 °C)');
  });

  it('names every heater that is on, up to three', async () => {
    const objects = [...DEFAULT_OBJECTS, 'heater_generic chamber', 'heater_generic dry_box'];
    const status = idleStatus();
    Object.assign(status, {
      extruder: { temperature: 200.4, target: 200 },
      heater_bed: { temperature: 60.2, target: 60 },
      'heater_generic chamber': { temperature: 34.9, target: 35 },
      'heater_generic dry_box': { temperature: 45.5, target: 45 },
    });
    const { answer } = await askBusy(world({ status, objects }));
    expect(answer.busy).toBe(true);
    expect(answer.reason).toBe('a heater is on (Nozzle 200 °C, Bed 60 °C, Chamber 35 °C and 1 more)');
  });

  it('is free when the print is finished', async () => {
    const { answer } = await askBusy(world({ status: idleStatus({ state: 'complete' }) }));
    expect(answer.busy).toBe(false);
  });

  it('is free when Klipper is shut down: the print is already lost', async () => {
    for (const state of ['shutdown', 'error']) {
      const { answer } = await askBusy(world({ server: { klippy_state: state }, status: printingStatus({ state: 'printing' }) }));
      expect(answer.busy, state).toBe(false);
      expect(answer.reason, state).toContain(`Klipper is in ${state}`);
    }
  });

  it('asks /printer/info for the state only when /server/info does not give it', async () => {
    const { answer, requests } = await askBusy(world({
      server: { klippy_state: undefined }, info: { state: 'shutdown' }, status: printingStatus({ state: 'printing' }),
    }));
    expect(answer.busy).toBe(false);
    expect(requests.map(r => new URL(r.path, 'http://127.0.0.1').pathname))
      .toEqual(['/server/info', '/printer/info']);

    // A 503 there is the "Klipper is not connected" answer, which is "cannot tell", not "free".
    const disconnected = await askBusy(world({
      server: { klippy_state: undefined }, over: { '/printer/info': { status: 503 } },
    }));
    expect(disconnected.answer.busy).toBeNull();
    expect(disconnected.answer.reason).toContain('not connected');
  });

  it('cannot tell when Klipper is disconnected, starting, or in a state it does not know', async () => {
    const cases: [string, World][] = [
      ['disconnected', world({ server: { klippy_connected: false } })],
      ['startup', world({ server: { klippy_state: 'startup' } })],
      ['odd', world({ server: { klippy_state: 'cancelling' } })],
    ];
    for (const [name, one] of cases) {
      const { answer } = await askBusy(one);
      expect(answer.busy, name).toBeNull();
    }
  });

  it('cannot tell when Moonraker is unreachable, wants a login, or answers an error', async () => {
    const fake = await startFake(world());
    const url = fake.url;
    await fake.close();
    const gone = await runScript('guard', { moonraker_url: url });
    expect(gone.code, gone.stderr).toBe(0);
    const unreachable = JSON.parse(gone.stdout);
    expect(unreachable.busy).toBeNull();
    expect(unreachable.reason).toContain('not reachable');

    const login = await askBusy(world({ over: { '/server/info': { status: 401 } } }));
    expect(login.answer.busy).toBeNull();
    expect(login.answer.reason).toContain('login');

    const broken = await askBusy(world({ over: { '/printer/objects/list': { status: 500 } } }));
    expect(broken.answer.busy).toBeNull();
    expect(broken.answer.reason).toContain('HTTP 500');
  }, 20000);

  it('cannot tell when the answer is not JSON, or not the shape it asked for', async () => {
    const html = await askBusy(world({ over: { '/server/info': { status: 200, raw: '<html>not moonraker</html>' } } }));
    expect(html.answer.busy).toBeNull();
    expect(html.answer.reason).toContain('not JSON');

    const noList = await askBusy(world({ over: { '/printer/objects/list': { status: 200, raw: '{"result":{}}' } } }));
    expect(noList.answer.busy).toBeNull();
    expect(noList.answer.reason).toContain('did not list');
  });

  it('cannot tell when an object the printer listed is missing from the answer', async () => {
    const status = idleStatus();
    (status as Obj).idle_timeout = null;
    const { answer } = await askBusy(world({ status }));
    expect(answer.busy).toBeNull();
    expect(answer.reason).toContain('did not report Idle timeout');
  });

  it('cannot tell when a heater does not report its target', async () => {
    const status = idleStatus();
    (status as Obj).heater_bed = { temperature: 21.4, target: null };
    const { answer } = await askBusy(world({ status }));
    expect(answer.busy).toBeNull();
    expect(answer.reason).toContain('did not say whether Bed is heating');
  });

  it('cannot tell when Klipper does not report print_stats, or the state is one it does not know', async () => {
    const noStats = await askBusy(world({ objects: ['webhooks', 'idle_timeout', 'extruder', 'heater_bed'] }));
    expect(noStats.answer.busy).toBeNull();
    expect(noStats.answer.reason).toContain('does not report print_stats');

    const odd = await askBusy(world({ status: idleStatus({ state: 'cancelling' }) }));
    expect(odd.answer.busy).toBeNull();
    expect(odd.answer.reason).toContain('does not know');
  });

  it('answers free without a single request when the printer is on another machine', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    const port = new URL(fake.url).port;
    const started = Date.now();
    // TEST-NET-1: a valid address that is never this machine's, so the answer needs no request at all.
    const run = await runScript('guard', { moonraker_url: `http://192.0.2.1:${port}` });
    expect(run.code, run.stderr).toBe(0);
    const answer = JSON.parse(run.stdout);
    expect(answer.busy).toBe(false);
    expect(answer.reason).toContain('another machine');
    expect(answer.reason).toContain('192.0.2.1');
    expect(fake.requests).toEqual([]);
    expect(Date.now() - started).toBeLessThan(4000);
  }, 20000);

  it('cannot tell when the printer name does not resolve', async () => {
    const run = await runScript('guard', { moonraker_url: 'http://printer.invalid:7125' });
    expect(run.code, run.stderr).toBe(0);
    const answer = JSON.parse(run.stdout);
    expect(answer.busy).toBeNull();
    expect(answer.reason).toContain('does not resolve');
  }, 20000);

  it('refuses an address that is not a bare Moonraker address, without sending anything', async () => {
    const fake = await startFake(world());
    fakes.push(fake);
    for (const bad of [`${fake.url}/gcodes`, 'http://user:pw@127.0.0.1:7125', 'not a url']) {
      const run = await runScript('guard', { moonraker_url: bad });
      expect(run.code, run.stderr).toBe(0);
      const answer = JSON.parse(run.stdout);
      expect(answer.busy, bad).toBeNull();
      expect(answer.reason, bad).toContain('not valid');
    }
    expect(fake.requests).toEqual([]);
  });

  it('gives up within its own budget on a Moonraker that does not answer, well under the 12 s cap', async () => {
    const fake = await startFake({ ...world(), delayMs: 8000 });
    fakes.push(fake);
    const started = Date.now();
    const run = await runScript('guard', { moonraker_url: fake.url });
    const elapsed = Date.now() - started;
    expect(run.code, run.stderr).toBe(0);
    const answer = JSON.parse(run.stdout);
    expect(answer.busy).toBeNull();
    expect(answer.reason).toContain('4 seconds');
    expect(elapsed).toBeGreaterThanOrEqual(3800);
    expect(elapsed).toBeLessThan(12000);
  }, 20000);

  it('cannot tell when python3 is missing', async () => {
    const empty = fs.mkdtempSync(path.join(process.cwd(), '.klipper-guard-no-python-'));
    try {
      for (const tool of ['sh', 'cat', 'mktemp', 'rm']) {
        const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
        if (found) fs.symlinkSync(found, path.join(empty, tool));
      }
      const run = await runScript('guard', { moonraker_url: 'http://127.0.0.1:7125' }, { PATH: empty });
      expect(run.code, run.stderr).toBe(0);
      const answer = JSON.parse(run.stdout);
      expect(answer.busy).toBeNull();
      expect(answer.label).toBe('Klipper printer');
      expect(answer.reason).toContain('python3');
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it('uses the printer name as its label, on one line, and the package name when there is none', async () => {
    const named = await askBusy(world(), { title: 'Voron 2.4' });
    expect(named.answer.label).toBe('Voron 2.4');
    // A hostile name stays data: the line breaks are collapsed, nothing else is changed.
    const hostile = await askBusy(world(), { title: '<b>Voron</b>\n2.4' });
    expect(hostile.answer.label).toBe('<b>Voron</b> 2.4');
    const empty = await askBusy(world(), { title: '' });
    expect(empty.answer.label).toBe('Klipper printer');
    const long = await askBusy(world(), { title: 'x'.repeat(200) });
    expect(long.answer.label.length).toBeLessThanOrEqual(60);
  });

  it('never asks for a file or the disk, and only ever sends a GET to the fixed paths', async () => {
    const objects = [...DEFAULT_OBJECTS, 'heater_generic chamber', 'filament_switch_sensor runout'];
    for (const one of [world(), world({ status: idleStatus() }), world({ objects })]) {
      const { requests } = await askBusy(one);
      expect(requests.some(r => r.path.startsWith('/server/files/'))).toBe(false);
    }
  });

  it('reaches Bosun through askGuard as busy, free and cannot-tell', async () => {
    const printing = await startFake(world());
    fakes.push(printing);
    const busy = await askThroughBosun(printing.url);
    expect(busy).toEqual({
      state: 'busy', widgetType: 'klipper', label: 'Klipper printer',
      reason: 'printing benchy.gcode, 42%, about 14 min left',
    });

    const idle = await startFake(world({ status: idleStatus() }));
    fakes.push(idle);
    expect(await askThroughBosun(idle.url)).toEqual({
      state: 'free', widgetType: 'klipper', label: 'Klipper printer', reason: null,
    });

    const named = await startFake(world());
    fakes.push(named);
    const labelled = await askThroughBosun(named.url, 'Voron 2.4');
    expect(labelled.state).toBe('busy');
    expect(labelled.label).toBe('Voron 2.4');

    const closed = await startFake(world({ over: { '/server/info': { status: 401 } } }));
    fakes.push(closed);
    const unknown = await askThroughBosun(closed.url);
    expect(unknown.state).toBe('unknown');
    expect(unknown.widgetType).toBe('klipper');
    // Bosun passes on the check's own sentence for a `null` answer.
    expect(unknown.reason).toContain('Moonraker wants a login');
  });
});
