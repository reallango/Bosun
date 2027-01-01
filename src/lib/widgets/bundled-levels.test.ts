import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { catalogIds, readBundledPackages, widgetsDir } from './bundled';
import { requiredApiLevel } from './api-level';

/**
 * The minimum widget API level a manifest needs, derived from the spec keys it uses, following the history table in
 * widgets/README.md. An older Bosun cannot honour these keys (it would render the widget wrongly or refuse it), so a
 * package that uses one must declare a level at least this high: `requires.api` is what defers the package's install
 * until every node of the cluster can run it.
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
    case 'credentials': bump(12); break;
    // Level 36: a camera block (the package's own camera, live or the newest picture).
    case 'camera': bump(36); break;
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
      if (given(v.row, 'image')) bump(36);
    }
    if (Array.isArray(v.columns)) for (const c of v.columns) if (isObj(c)) { if (given(c, 'sort')) bump(4); if (given(c, 'tones')) bump(19); if (given(c, 'image')) bump(36); }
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
  // Level 35: the busy guard a disruptive action (or a restart) asks before it runs.
  if (isObj(spec.guard)) bump(35);
  // Level 36: the camera the package offers (a stream, a permission and when Bosun records pictures).
  if (isObj(spec.camera)) bump(36);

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
    if (a.disruptive === true) bump(35);
    if (Array.isArray(a.variants)) for (const v of a.variants) if (isObj(v) && given(v, 'before')) bump(9);
    if (isObj(a.params)) for (const p of Object.values(a.params)) {
      if (isObj(p) && (p.type === 'text' || given(p, 'maxLines') || given(p, 'linePattern'))) bump(2);
      if (isObj(p) && p.format === 'rate') bump(10);
      if (isObj(p) && given(p, 'hash')) bump(23);
    }
  }
  for (const ds of isObj(spec.datasets) ? Object.values(spec.datasets) : []) {
    if (isObj(ds) && isObj(ds.target) && given(ds.target, 'byKind')) bump(9);
    // Level 29: a dataset fills a script parameter from the widget's stored settings.
    if (isObj(ds) && isObj(ds.args) && Object.keys(ds.args).length) bump(29);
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

describe('every bundled package declares the API level it uses', () => {
  const ids = catalogIds();

  it('has a readable manifest', () => {
    expect(ids.length).toBeGreaterThan(0);
  });

  for (const id of ids) {
    it(`${id} declares requires.api at least the level its spec needs`, () => {
      const raw = JSON.parse(fs.readFileSync(path.join(widgetsDir(), id, 'manifest.json'), 'utf8')) as Obj;
      const needed = manifestLevel(raw);
      const declared = requiredApiLevel(isObj(raw.requires) ? (raw.requires as never) : undefined);
      // Derived from the README's history table; 36 is the newest level this build knows.
      expect(needed).toBeLessThanOrEqual(36);
      expect(declared).toBeGreaterThanOrEqual(needed);
    });
  }

  it('asks for level 25 for a block or a field that hides below a height', () => {
    const block = { widgets: [{ type: 'sample', spec: { version: 2, view: { type: 'fields', blocks: [{ type: 'text', text: 'x', hideBelowHeight: 'sm' }] } } }] };
    expect(manifestLevel(block)).toBe(25);
    const field = { widgets: [{ type: 'sample', spec: { version: 2, view: { type: 'fields', blocks: [{ type: 'kv', items: [{ label: 'A', value: '{a}', format: 'text', hideBelowHeight: 'md' }] }] } } }] };
    expect(manifestLevel(field)).toBe(25);
    const ring = { widgets: [{ type: 'sample', spec: { version: 2, view: { type: 'fields', blocks: [{ type: 'gauges', items: [{ label: 'A', value: '{a}', hideBelow: 'sm' }] }] } } }] };
    expect(manifestLevel(ring)).toBe(25);
  });

  it('asks for level 30 for a list row icon or link', () => {
    const icon = { widgets: [{ type: 'sample', spec: { version: 1, view: { type: 'list', row: { title: '{name}', icon: '{icon}', actions: [] } } } }] };
    expect(manifestLevel(icon)).toBe(30);
    const link = { widgets: [{ type: 'sample', spec: { version: 1, view: { type: 'list', row: { title: '{name}', link: { url: '{webui}', label: 'Open WebUI' }, actions: [] } } } }] };
    expect(manifestLevel(link)).toBe(30);
  });

  it('asks for level 35 for a busy guard or a disruptive action', () => {
    const guard = { widgets: [{ type: 'sample', spec: { version: 2, guard: { script: 'busy' } } }] };
    expect(manifestLevel(guard)).toBe(35);
    const disruptive = { widgets: [{ type: 'sample', spec: { version: 2, actions: [{ id: 'go', label: 'Go', kind: 'script', permission: 'p.go', disruptive: true }] } }] };
    expect(manifestLevel(disruptive)).toBe(35);
  });

  it('asks for level 36 for a camera, a camera block or a row picture', () => {
    const camera = { widgets: [{ type: 'sample', spec: { version: 2, camera: { script: 'frames', permission: 'sample.camera' } } }] };
    expect(manifestLevel(camera)).toBe(36);
    const block = { widgets: [{ type: 'sample', spec: { version: 2, view: { blocks: [{ type: 'camera', mode: 'live', history: true }] } } }] };
    expect(manifestLevel(block)).toBe(36);
    const row = { widgets: [{ type: 'sample', spec: { version: 1, view: { type: 'list', row: { title: '{name}', actions: [], image: { action: 'thumb', params: {} } } } } }] };
    expect(manifestLevel(row)).toBe(36);
    const column = { widgets: [{ type: 'sample', spec: { version: 1, view: { type: 'table', columns: [{ title: 'A', value: '{a}', format: 'text', image: { action: 'thumb', params: {} } }] } } }] };
    expect(manifestLevel(column)).toBe(36);
  });

  it('asks for level 31 for a boot mapping or an explicit-only permission', () => {
    const boot = { widgets: [{ type: 'sample', spec: { version: 2, view: { blocks: [{ type: 'files', dataset: 'list', boot: { list: 'list_boot' } }] } } }] };
    expect(manifestLevel(boot)).toBe(31);
    const explicit = { permissions: [{ id: 'sample.boot', defaultLevel: 'explicit' }], widgets: [{ type: 'sample', spec: { version: 2 } }] };
    expect(manifestLevel(explicit)).toBe(31);
  });

  it('asks for level 19 for an included script fragment', () => {
    const included = { widgets: [{ type: 'sample', spec: {
      version: 2,
      scripts: { run: { as: 'service', linux: 'scripts/run.sh', include: { linux: ['scripts/lib/shared.sh'] } } },
    } }] };
    expect(manifestLevel(included)).toBe(19);
  });

  it('asks for level 29 for a dataset that fills its arguments from settings', () => {
    const fromSettings = { widgets: [{ type: 'sample', spec: {
      version: 2,
      scripts: { list: { as: 'service', linux: 'scripts/list.sh', params: { backends: { type: 'string', maxLength: 20, pattern: '^[a-z,]*$', default: 'none' } } } },
      datasets: { items: { script: 'list', permission: 'sample.view', cacheSec: 0, args: { backends: 'config.sample.backends' } } },
    } }] };
    expect(manifestLevel(fromSettings)).toBe(29);
  });

  it('asks for level 18 for a terminal (shell view) block', () => {
    const terminal = { widgets: [{ type: 'sample', spec: {
      version: 2,
      screens: { shell: { kind: 'page', blocks: [{ type: 'terminal', action: 'go' }] } },
    } }] };
    expect(manifestLevel(terminal)).toBe(18);
  });

  it('asks for level 19 for a joined table, including inside a view block', () => {
    const joined = { widgets: [{ type: 'sample', spec: {
      version: 2,
      screens: { manage: { kind: 'page', blocks: [{ type: 'view', view: {
        type: 'table', columns: [{ title: 'Name', value: '{name}' }],
        join: { path: 'datasets.updates', on: { name: 'container' }, as: 'update' },
      } }] } },
    } }] };
    expect(manifestLevel(joined)).toBe(19);
  });

  it('asks for level 20 for a collector `when` and settings written by an action', () => {
    const collector = { widgets: [{ type: 'sample', spec: {
      version: 2, data: { source: 'command', as: 'service', command: 'true', when: { field: 'config.ready', equals: true } },
    } }] };
    expect(manifestLevel(collector)).toBe(20);
    const probe = { widgets: [{ type: 'sample', spec: {
      version: 2, state: { script: 'run', periodSec: 60, fields: { a: 'string' }, when: { field: 'config.ready', equals: true } },
      scripts: { run: { as: 'service', linux: 'scripts/run.sh' } },
    } }] };
    expect(manifestLevel(probe)).toBe(20);
    const saves = { widgets: [{ type: 'sample', spec: {
      version: 2, scripts: { run: { as: 'service', linux: 'scripts/run.sh' } },
      actions: [{ id: 'scan', label: 'Scan', permission: 'sample.run', kind: 'script', script: 'run', stores: 'config', configMap: { 'sample.at': 'at' } }],
    } }] };
    expect(manifestLevel(saves)).toBe(20);
    const settingPath = { widgets: [{ type: 'sample', spec: {
      version: 2, view: { blocks: [{ type: 'view', path: 'config.items', view: { type: 'table', columns: [{ title: 'Name', value: '{name}' }] } }] },
    } }] };
    expect(manifestLevel(settingPath)).toBe(20);
  });

  it('asks for level 21 for a VNC display action and 22 for a snapshot provider', () => {
    const display = { widgets: [{ type: 'sample', spec: {
      version: 2, scripts: { show: { as: 'service', linux: 'scripts/show.sh' } },
      actions: [{ id: 'console', label: 'Console', permission: 'sample.view', kind: 'display', display: { script: 'show' }, target: { kind: 'vm', param: 'id' } }],
    } }] };
    expect(manifestLevel(display)).toBe(21);
    const snapshot = { widgets: [{ type: 'sample', spec: {
      version: 2,
      scripts: {
        show: { as: 'service', linux: 'scripts/show.sh' },
        shot: { as: 'service', windows: 'scripts/shot.ps1' },
        input: { as: 'service', windows: 'scripts/input.ps1' },
      },
      actions: [{ id: 'console', label: 'Console', permission: 'sample.view', kind: 'display',
        display: { script: 'show', screenshot: 'shot', input: 'input' }, target: { kind: 'vm', param: 'id' } }],
    } }] };
    expect(manifestLevel(snapshot)).toBe(22);
  });

  it('asks for level 23 for a hashed parameter', () => {
    const hashed = { widgets: [{ type: 'sample', spec: {
      version: 2, scripts: { run: { as: 'service', linux: 'scripts/run.sh', params: { password: { type: 'text', maxLength: 100, maxLines: 1, hash: 'sha512-crypt' } } } },
    } }] };
    expect(manifestLevel(hashed)).toBe(23);
  });

  it('asks for level 19 for badge tones and an invalidating action', () => {
    const tones = { widgets: [{ type: 'sample', spec: {
      version: 2,
      view: { type: 'table', columns: [{ title: 'Update', value: '{update}', format: 'badge', tones: { available: 'warning' } }] },
    } }] };
    expect(manifestLevel(tones)).toBe(19);
    const invalidates = { widgets: [{ type: 'sample', spec: {
      version: 2,
      datasets: { updates: { script: 'check', permission: 'sample.view', cacheSec: 300 } },
      actions: [{ id: 'update', label: 'Update', permission: 'sample.view', kind: 'script', variants: [{ script: 'check' }], invalidates: ['updates'] }],
      scripts: { check: { as: 'service', timeoutSec: 30, linux: 'check.sh' } },
    } }] };
    expect(manifestLevel(invalidates)).toBe(19);
  });

  it('asks for level 17 for a columns meter layout and keeps grid at level 11', () => {
    const meters = (layout: string) => ({ widgets: [{ type: 'sample', spec: {
      version: 2,
      view: { type: 'layout', blocks: [{ type: 'meters', layout, item: { label: '{x}', value: '{y}' } }] },
    } }] });
    expect(manifestLevel(meters('grid'))).toBe(11);
    expect(manifestLevel(meters('columns'))).toBe(17);
  });

  it('still validates every bundled package with the current validator', () => {
    const { errors, packages } = readBundledPackages(undefined, ids);
    expect(errors).toEqual([]);
    expect(packages.map(p => p.manifest.id).sort()).toEqual([...ids].sort());
  });
});
