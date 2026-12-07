import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateWidgetSpec } from './spec';
import { anyExpandable, expandLines, validateExpand, MAX_EXPAND_LINES } from './expand';
import { gaugeEntriesFromRows, gaugeItemsFromRows, type GaugeItem } from './gauges';
import type { Block } from './spec-v2';

const EXPAND = { path: 'children', item: { label: '{filesystem}', sub: '{mountPoint}', value: '{usagePercent}', unit: '%', thresholds: { warning: 80, danger: 90 } } };

const spec = (blocks: unknown, view?: unknown) => validateWidgetSpec({
  version: 2,
  data: { source: 'snapshot', section: 'disks', permission: 'dk.view' },
  actions: [],
  view: view ?? { type: 'layout', blocks },
}, ['dk.view']);

const blocksOf = (r: ReturnType<typeof spec>): Block[] => {
  if (!r.ok) throw new Error(r.error);
  return r.value.view.blocks ?? [];
};

describe('validateExpand', () => {
  it('accepts nothing, and a path with a row template', () => {
    expect(validateExpand(undefined, 'x')).toEqual({ ok: true, value: undefined });
    const ok = validateExpand(EXPAND, 'x');
    expect(ok.ok && ok.value?.path).toBe('children');
  });

  it('refuses a bad path, a missing item and a non-object', () => {
    expect(validateExpand({ ...EXPAND, path: 'a b' }, 'x').ok).toBe(false);
    expect(validateExpand({ path: 'children' }, 'x').ok).toBe(false);
    expect(validateExpand({ path: 'children', item: { label: '{a}' } }, 'x').ok).toBe(false);
    expect(validateExpand('children', 'x').ok).toBe(false);
  });
});

describe('expandLines', () => {
  const ex = (() => { const v = validateExpand(EXPAND, 'x'); if (!v.ok || !v.value) throw new Error('bad'); return v.value; })();
  const pool = { filesystem: 'zroot', children: [
    { filesystem: 'zroot/ROOT', mountPoint: '/', usagePercent: 20 },
    { filesystem: 'zroot/home', mountPoint: '/home', usagePercent: 92 },
  ] };

  it('writes one line per entry of the row, with its tone', () => {
    const lines = expandLines(ex, pool);
    expect(lines.map(l => [l.label, l.sub, l.valueText, l.pct, l.tone])).toEqual([
      ['zroot/ROOT', '/', '20%', 20, null],
      ['zroot/home', '/home', '92%', 92, 'danger'],
    ]);
  });

  it('is empty for a row without a list, an empty list, no spec or a non-row', () => {
    expect(expandLines(ex, { filesystem: '/dev/ada0p2' })).toEqual([]);
    expect(expandLines(ex, { children: [] })).toEqual([]);
    expect(expandLines(undefined, pool)).toEqual([]);
    expect(expandLines(ex, null)).toEqual([]);
    expect(expandLines(ex, { children: 'x' })).toEqual([]);
  });

  it('cuts a runaway list', () => {
    const many = { children: Array.from({ length: MAX_EXPAND_LINES + 50 }, (_, i) => ({ filesystem: `d${i}`, usagePercent: 1 })) };
    expect(expandLines(ex, many)).toHaveLength(MAX_EXPAND_LINES);
  });
});

describe('expand in a spec', () => {
  it('is kept on a bar meters block, a gauges list and a table view', () => {
    const meters = blocksOf(spec([{ type: 'meters', path: 'disks', shape: 'bar', expand: EXPAND, item: { label: '{mountPoint}', value: '{usagePercent}' } }]))[0];
    expect(meters.type === 'meters' && meters.expand?.path).toBe('children');
    const gauges = blocksOf(spec([{ type: 'gauges', path: 'disks', expand: EXPAND, item: { label: '{mountPoint}', value: '{usagePercent}' } }]))[0];
    expect(gauges.type === 'gauges' && gauges.expand?.path).toBe('children');
    const table = spec([], { type: 'layout', blocks: [{ type: 'view', path: 'disks', view: { type: 'table', expand: EXPAND, columns: [{ title: 'Mount', value: '{mountPoint}' }] } }] });
    const inner = blocksOf(table)[0];
    expect(inner.type === 'view' && inner.view.expand?.path).toBe('children');
  });

  it('is refused where there is no row to open: ring or columns meters, fixed gauges, list views', () => {
    const item = { label: '{mountPoint}', value: '{usagePercent}' };
    expect(spec([{ type: 'meters', path: 'disks', shape: 'ring', expand: EXPAND, item }]).ok).toBe(false);
    expect(spec([{ type: 'meters', path: 'disks', shape: 'bar', layout: 'columns', expand: EXPAND, item }]).ok).toBe(false);
    expect(spec([{ type: 'gauges', items: [{ label: 'A', value: '1' }], expand: EXPAND }]).ok).toBe(false);
    const list = spec([], { type: 'layout', blocks: [{ type: 'view', view: { type: 'list', expand: EXPAND, row: { title: '{a}', actions: [] } } }] });
    expect(list.ok).toBe(false);
  });

  it('is refused with a bad template, naming the block', () => {
    const r = spec([{ type: 'meters', path: 'disks', shape: 'bar', expand: { path: 'children' }, item: { label: '{a}', value: '{b}' } }]);
    expect(r.ok).toBe(false);
  });
});

describe('gaugeEntriesFromRows', () => {
  const item: GaugeItem = { label: '{mountPoint}', value: '{usagePercent}' };
  const rows = [{ mountPoint: '/a', usagePercent: 1, children: [{ x: 1 }] }, { mountPoint: '/b', usagePercent: 2 }];

  it('pairs each ring with its row, and gaugeItemsFromRows is the same rings', () => {
    const entries = gaugeEntriesFromRows(item, rows);
    expect(entries.map(e => e.row)).toEqual(rows);
    expect(entries.map(e => e.item)).toEqual(gaugeItemsFromRows(item, rows));
    expect(entries[0].item.label).toBe('/a');
  });
});

describe('the bundled Disk Usage widget', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets/disk_usage/manifest.json'), 'utf8'));
  const spec0 = manifest.widgets[0].spec;
  const found: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (o.expand) found.push(String((o as { type?: string }).type ?? 'table'));
      Object.values(o).forEach(walk);
    }
  };
  walk(spec0.view);

  it('offers the expander in the bars, gauges and table looks, and needs API level 27 for it', () => {
    expect(found.sort()).toEqual(['gauges', 'meters', 'table']);
    expect(manifest.requires.api).toBe(27);
  });

  it('is a valid spec', () => {
    const r = validateWidgetSpec(spec0, ['disk_usage.view']);
    if (!r.ok) throw new Error(r.error);
    expect(r.ok).toBe(true);
  });
});

describe('anyExpandable', () => {
  const spec = { path: 'children', item: { label: '{filesystem}', value: '{usagePercent}' } } as unknown as Parameters<typeof anyExpandable>[0];
  it('is true when any row has a list, so every row reserves the chevron column', () => {
    expect(anyExpandable(spec, [{ mountPoint: '/' }, { mountPoint: '/tank', children: [{ filesystem: 'tank/a', usagePercent: 1 }] }])).toBe(true);
  });
  it('is false when no row has a list (Linux and Windows disks), so nothing is reserved', () => {
    expect(anyExpandable(spec, [{ mountPoint: '/' }, { mountPoint: '/data', children: [] }])).toBe(false);
    expect(anyExpandable(spec, [])).toBe(false);
  });
  it('is false without an expand spec', () => {
    expect(anyExpandable(undefined, [{ children: [{ filesystem: 'x' }] }])).toBe(false);
  });
});
