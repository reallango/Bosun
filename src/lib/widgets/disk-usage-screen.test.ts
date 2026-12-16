import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateWidgetSpec } from './runtime/spec';
import { visible } from './runtime/layout';
import { visibleMeterRows } from './runtime/meters';
import { gaugeEntriesFromRows } from './runtime/gauges';
import type { Block } from './runtime/spec-v2';

const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets', 'disk_usage', 'manifest.json'), 'utf8'));
const parsed = validateWidgetSpec(raw.widgets[0].spec, ['disk_usage.view']);
if (!parsed.ok) throw new Error(parsed.error);
const blocks: Block[] = parsed.value.view.type === 'layout' ? parsed.value.view.blocks ?? [] : [];

const block = <T extends Block['type']>(type: T): Extract<Block, { type: T }> => {
  const b = blocks.find(x => x.type === type);
  if (!b) throw new Error(`no ${type} block`);
  return b as Extract<Block, { type: T }>;
};

const disks = [
  { mountPoint: '/', filesystem: 'rootfs', fsType: 'rootfs', usagePercent: 8 },
  { mountPoint: '/mnt/disk1', filesystem: '/dev/md1p1', fsType: 'xfs', usagePercent: 88 },
  { mountPoint: '/mnt/user0', filesystem: 'shfs', fsType: 'fuse.shfs', usagePercent: 68, informational: true, role: 'User shares (merged view)' },
];

const ctx = (unraidArray?: string, look = 'gauges') => ({
  data: { disks, metrics: {}, ...(unraidArray ? { system: { unraid_array: unraidArray } } : {}) },
  config: { look },
});

describe('Disk Usage screen: a stopped Unraid array', () => {
  const notice = blocks.find(b => b.type === 'notice' && b.text.includes('Unraid array is stopped'));
  if (!notice) throw new Error('no stopped-array notice');

  it('shows the notice only when the collected array state is stopped', () => {
    expect(visible(notice, ctx('stopped'))).toBe(true);
    expect(visible(notice, ctx('started'))).toBe(false);
    expect(visible(notice, ctx('unknown'))).toBe(false);
    expect(visible(notice, ctx())).toBe(false);
  });

  it('shows the notice in every look', () => {
    for (const look of ['tiles', 'gauges', 'bars', 'table']) {
      expect(visible(notice, ctx('stopped', look))).toBe(true);
    }
  });

  it('does not show "No disk data yet" while the array is stopped and the root disk is still mounted', () => {
    const empty = blocks.find(b => b.type === 'notice' && b.text === 'No disk data yet');
    if (!empty) throw new Error('no empty notice');
    expect(visible(empty, ctx('stopped'))).toBe(false);
  });
});

describe('Disk Usage screen: the merged user-share view is informational', () => {
  it('keeps informational rows out of the thresholded rings and bars', () => {
    expect(gaugeEntriesFromRows(block('gauges').item!, disks).map(e => e.item.label)).toEqual(['/', '/mnt/disk1']);
    expect(visibleMeterRows(block('meters').item, disks).map(r => r.mountPoint)).toEqual(['/', '/mnt/disk1']);
  });

  it('shows them, muted, in their own section outside the table look', () => {
    const section = blocks.find(b => b.type === 'section' && b.title === 'User shares (merged view)');
    if (!section || section.type !== 'section') throw new Error('no user-shares section');
    for (const look of ['tiles', 'gauges', 'bars']) expect(visible(section, ctx('started', look))).toBe(true);
    expect(visible(section, ctx('started', 'table'))).toBe(false);
    expect(visible(section, { data: { disks: disks.filter(d => !d.informational) }, config: { look: 'gauges' } })).toBe(false);
    const inner = section.blocks[0];
    expect(inner.type).toBe('meters');
    if (inner.type !== 'meters') return;
    expect(inner.item.emphasis).toBe('muted');
    expect(visibleMeterRows(inner.item, disks).map(r => r.mountPoint)).toEqual(['/mnt/user0']);
  });

  it('labels the row in the table', () => {
    const table = block('view');
    if (table.view.type !== 'table') throw new Error('not a table');
    expect(table.view.columns).toContainEqual({ title: 'Note', value: '{role}', format: 'text', hideBelow: 'md' });
  });
});
