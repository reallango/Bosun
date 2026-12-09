import { describe, it, expect } from 'vitest';
import { allows } from '@/lib/widgets/min-sizes';
import { layoutForBreakpoint, GRID_COLS, applyLayoutEdit, applyLayoutEverywhere, resetLayoutAt, toBaseRect, hasOwnLayout, sizePresetsFor, floorPresetsFor, type LayoutSource } from './widget-sizes';
import type { GridBreakpoint } from '@/types/dashboard';

const row = [0, 16, 32].map((x, i) => ({ id: `w${i}`, grid_x: x, grid_y: 0, grid_w: 16, grid_h: 10, grid_min_w: 4, grid_min_h: 4 }));

describe('size presets for a look', () => {
  it('lists only presets that reach one of the look\'s footprints', () => {
    const ids = sizePresetsFor([{ w: 12, h: 8 }]).map(p => p.id);
    expect(ids).not.toContain('tiny');
    expect(ids).not.toContain('small');
    expect(ids).toContain('medium-sm');
  });

  it('keeps a wide preset that reaches the wide-and-short shape, but not a short one that misses it', () => {
    const ids = sizePresetsFor([{ w: 20, h: 8 }, { w: 12, h: 10 }, { w: 8, h: 16 }]).map(p => p.id);
    expect(ids).toContain('medium');
    expect(ids).not.toContain('wide-sm');
    expect(ids).not.toContain('tiny');
  });

  it('allows every preset when the look has no floor', () => {
    expect(sizePresetsFor([])).toHaveLength(12);
  });
});

describe('layoutForBreakpoint', () => {
  it('keeps a full lg row side by side without overlaps on every multi-column breakpoint', () => {
    for (const bp of ['xxl', 'xl', 'md', 'sm'] as GridBreakpoint[]) {
      const items = layoutForBreakpoint(row, bp);
      const sorted = [...items].sort((a, b) => a.x - b.x);
      for (let i = 1; i < sorted.length; i++) {
        expect(sorted[i].x, `${bp} overlap`).toBeGreaterThanOrEqual(sorted[i - 1].x + sorted[i - 1].w);
      }
      expect(sorted.every(it => it.y === 0)).toBe(true);
      const last = sorted[sorted.length - 1];
      expect(last.x + last.w).toBeLessThanOrEqual(GRID_COLS[bp]);
    }
  });
  it('stacks widgets full width on phones', () => {
    const items = layoutForBreakpoint(row, 'xxs');
    expect(items.map(i => [i.x, i.w])).toEqual([[0, GRID_COLS.xxs], [0, GRID_COLS.xxs], [0, GRID_COLS.xxs]]);
    expect(items.map(i => i.y)).toEqual([0, 10, 20]);
  });
});

describe('one base layout that follows the last edit', () => {
  type Base = { grid_x: number; grid_y: number; grid_w: number; grid_h: number };
  const asSource = (id: string, r: ReturnType<typeof applyLayoutEdit>, prev: Base) => ({
    id,
    grid_x: r.grid?.x ?? prev.grid_x, grid_y: r.grid?.y ?? prev.grid_y, grid_w: r.grid?.w ?? prev.grid_w, grid_h: r.grid?.h ?? prev.grid_h,
    layouts: r.layouts,
  });

  it('leaves old data exactly as it was: lg shows grid_* when nothing was arranged on lg', () => {
    const items = layoutForBreakpoint(row, 'lg');
    expect(items.map(i => [i.x, i.y, i.w, i.h])).toEqual([[0, 0, 16, 10], [16, 0, 16, 10], [32, 0, 16, 10]]);
  });

  it('an edit on a large screen is saved for it and becomes the base the other sizes follow', () => {
    // Arranged on xl (60 columns): two widgets of 30 side by side.
    const a = applyLayoutEdit({}, 'xl', { x: 0, y: 0, w: 30, h: 6 });
    const b = applyLayoutEdit({}, 'xl', { x: 30, y: 0, w: 30, h: 6 });
    expect(a.layouts.xl).toEqual({ x: 0, y: 0, w: 30, h: 6 });
    expect(a.grid).toEqual({ x: 0, y: 0, w: 24, h: 6 });
    expect(b.grid).toEqual({ x: 24, y: 0, w: 24, h: 6 });
    const widgets = [asSource('a', a, row[0]), asSource('b', b, row[1])];
    // A laptop (lg) that was never arranged now shows the same split, and so does md.
    expect(layoutForBreakpoint(widgets, 'lg').map(i => [i.x, i.w])).toEqual([[0, 24], [24, 24]]);
    expect(layoutForBreakpoint(widgets, 'md').map(i => [i.x, i.w])).toEqual([[0, 20], [20, 20]]);
    expect(layoutForBreakpoint(widgets, 'xl').map(i => [i.x, i.w])).toEqual([[0, 30], [30, 30]]);
  });

  it('a size that was arranged keeps its own arrangement when another size is edited', () => {
    const onLaptop = applyLayoutEdit({}, 'lg', { x: 4, y: 0, w: 6, h: 4 });
    expect(onLaptop.layouts.lg).toEqual({ x: 4, y: 0, w: 6, h: 4 });
    const thenWide = applyLayoutEdit(onLaptop.layouts, 'xl', { x: 0, y: 0, w: 60, h: 4 });
    expect(thenWide.grid).toEqual({ x: 0, y: 0, w: 48, h: 4 });
    const w = { id: 'w', grid_x: 0, grid_y: 0, grid_w: 48, grid_h: 4, layouts: thenWide.layouts };
    expect(layoutForBreakpoint([w], 'lg')[0]).toMatchObject({ x: 4, w: 6 });
    expect(layoutForBreakpoint([w], 'md')[0]).toMatchObject({ x: 0, w: 40 });
  });

  it('phone edits only change the phone order', () => {
    const r = applyLayoutEdit({ xl: { x: 0, y: 0, w: 10, h: 4 } }, 'xxs', { x: 0, y: 7, w: 2, h: 4 });
    expect(r.grid).toBeUndefined();
    expect(r.layouts).toEqual({ xl: { x: 0, y: 0, w: 10, h: 4 }, xxs: { x: 0, y: 7, w: 2, h: 4 } });
  });

  it('reset drops one size, use-everywhere drops all others', () => {
    expect(resetLayoutAt({ xl: { x: 0, y: 0, w: 1, h: 1 }, md: { x: 0, y: 0, w: 1, h: 1 } }, 'xl')).toEqual({ md: { x: 0, y: 0, w: 1, h: 1 } });
    expect(applyLayoutEverywhere('sm', { x: 6, y: 2, w: 6, h: 3 })).toEqual({ grid: { x: 12, y: 2, w: 12, h: 3 }, layouts: { sm: { x: 6, y: 2, w: 6, h: 3 } } });
    expect(applyLayoutEverywhere('lg', { x: 1, y: 0, w: 5, h: 3 })).toEqual({ grid: { x: 1, y: 0, w: 5, h: 3 }, layouts: {} });
  });

  it('scaling to the base keeps neighbours touching and every widget at least one column wide', () => {
    const left = toBaseRect({ x: 0, y: 0, w: 7, h: 2 }, 40);
    const right = toBaseRect({ x: 7, y: 0, w: 13, h: 2 }, 40);
    expect(left.x + left.w).toBe(right.x);
    expect(right.x + right.w).toBe(24);
    expect(toBaseRect({ x: 59, y: 0, w: 1, h: 1 }, 60).w).toBeGreaterThanOrEqual(1);
    expect(hasOwnLayout([{ id: 'x', layouts: { md: { x: 0, y: 0, w: 1, h: 1 } } }], 'md')).toBe(true);
    expect(hasOwnLayout([{ id: 'x', grid_x: 0 }], 'lg')).toBe(false);
  });
});

describe('optional max_size and phone_height hints', () => {
  const hinted = (over: Partial<LayoutSource>): LayoutSource => ({
    id: 'w', grid_x: 0, grid_y: 0, grid_w: 12, grid_h: 6, grid_min_w: 4, grid_min_h: 3, ...over,
  });

  it('scales max_size per breakpoint like the minimums', () => {
    const w = hinted({ grid_max_w: 16, grid_max_h: 8 });
    expect(layoutForBreakpoint([w], 'xl')[0]).toMatchObject({ maxW: 20, maxH: 8 });
    expect(layoutForBreakpoint([w], 'lg')[0]).toMatchObject({ maxW: 16, maxH: 8 });
    expect(layoutForBreakpoint([w], 'md')[0]).toMatchObject({ maxW: 13, maxH: 8 });
    expect(layoutForBreakpoint([w], 'sm')[0]).toMatchObject({ maxW: 8, maxH: 8 });
  });

  it('never scales a maximum below the minimum', () => {
    const w = hinted({ grid_min_w: 12, grid_max_w: 8 });
    expect(layoutForBreakpoint([w], 'lg')[0]).toMatchObject({ minW: 12, maxW: 12, w: 12 });
  });

  it('clamps a derived or saved rect to the maximum', () => {
    const big = hinted({ grid_w: 24, grid_h: 20, grid_max_w: 12, grid_max_h: 8 });
    expect(layoutForBreakpoint([big], 'lg')[0]).toMatchObject({ w: 12, h: 8 });
    const saved = hinted({ layouts: { md: { x: 0, y: 0, w: 20, h: 20 } }, grid_max_w: 12, grid_max_h: 8 });
    expect(layoutForBreakpoint([saved], 'md')[0]).toMatchObject({ w: 10, h: 8 });
  });

  it('uses phone_height when stacked, instead of the 6-24 row clamp', () => {
    expect(layoutForBreakpoint([hinted({ grid_h: 15, phone_height: 7 })], 'xxs')[0]).toMatchObject({ h: 7, w: GRID_COLS.xxs });
    expect(layoutForBreakpoint([hinted({ grid_h: 1, phone_height: 2 })], 'xs')[0].h).toBe(2);
    expect(layoutForBreakpoint([hinted({ grid_h: 30 })], 'xxs')[0].h).toBe(24);
    expect(layoutForBreakpoint([hinted({ grid_h: 1 })], 'xs')[0].h).toBe(6);
  });

  it('caps a stacked widget at max_size, including a saved phone arrangement', () => {
    expect(layoutForBreakpoint([hinted({ grid_h: 12, grid_max_h: 5 })], 'xxs')[0]).toMatchObject({ h: 5, maxH: 5 });
    expect(layoutForBreakpoint([hinted({ phone_height: 9, grid_max_h: 6 })], 'xxs')[0]).toMatchObject({ h: 6, maxH: 6 });
    const saved = hinted({ layouts: { xxs: { x: 0, y: 0, w: 2, h: 9 } }, grid_max_h: 5 });
    expect(layoutForBreakpoint([saved], 'xxs')[0]).toMatchObject({ h: 5, maxH: 5 });
  });

  it('keeps a phone arrangement the person saved', () => {
    const saved = hinted({ phone_height: 7, layouts: { xxs: { x: 0, y: 0, w: 4, h: 9 } } });
    expect(layoutForBreakpoint([saved], 'xxs')[0]).toMatchObject({ h: 9, w: GRID_COLS.xxs });
  });

  it('leaves widgets without hints exactly as before', () => {
    const items = layoutForBreakpoint([hinted({})], 'lg');
    expect(items[0]).toMatchObject({ w: 12, h: 6 });
    expect(items[0].maxW).toBeUndefined();
    expect(items[0].maxH).toBeUndefined();
  });
});

describe('alternative minimum footprints', () => {
  const alternatives = (over: Partial<LayoutSource> = {}): LayoutSource => ({
    id: 'w', grid_x: 0, grid_y: 0, grid_w: 8, grid_h: 5, grid_min_w: 3, grid_min_h: 4,
    grid_min_sizes: JSON.stringify([{ w: 6, h: 4 }, { w: 3, h: 7 }]), ...over,
  });

  it('puts every option, converted to the pixels it stands for, on the item and uses the loosest floor for RGL', () => {
    // The laptop grid is the reference, so it keeps the declared units; other sizes need the columns and rows with the same pixels.
    expect(layoutForBreakpoint([alternatives()], 'lg')[0]).toMatchObject({
      minW: 3, minH: 4, minSizes: [{ w: 6, h: 4 }, { w: 3, h: 7 }],
    });
    expect(layoutForBreakpoint([alternatives()], 'xl')[0]).toMatchObject({
      minW: 3, minH: 4, minSizes: [{ w: 6, h: 4 }, { w: 3, h: 7 }],
    });
    expect(layoutForBreakpoint([alternatives()], 'md')[0]).toMatchObject({
      minW: 3, minH: 5, minSizes: [{ w: 6, h: 5 }, { w: 3, h: 8 }],
    });
    expect(layoutForBreakpoint([alternatives()], 'sm')[0]).toMatchObject({
      minW: 3, minH: 5, minSizes: [{ w: 5, h: 5 }, { w: 3, h: 8 }],
    });
  });

  it('does not grow a floor with the number of columns: the same pixels on an extra-wide screen are fewer columns', () => {
    const wide = layoutForBreakpoint([alternatives({ grid_min_sizes: '[{"w":12,"h":5}]', grid_min_w: 12, grid_min_h: 5 })], 'xxl')[0];
    expect(wide.minSizes).toEqual([{ w: 10, h: 5 }]);
    // and fewer still as the window gets wider, because each column is wider
    const wider = layoutForBreakpoint([alternatives({ grid_min_sizes: '[{"w":12,"h":5}]', grid_min_w: 12, grid_min_h: 5 })], 'xxl', 2600)[0];
    expect(wider.minSizes).toEqual([{ w: 9, h: 5 }]);
  });

  it('uses the shortest option as the stacked height floor', () => {
    expect(layoutForBreakpoint([alternatives({ grid_h: 1 })], 'xxs')[0]).toMatchObject({
      w: GRID_COLS.xxs, minH: 5, minSizes: [{ w: 2, h: 5 }, { w: 1, h: 9 }],
    });
  });

  it('falls back to the single floor when a row has no option list', () => {
    expect(layoutForBreakpoint([alternatives({ grid_min_sizes: null, grid_min_w: 4, grid_min_h: 3 })], 'lg')[0])
      .toMatchObject({ minW: 4, minH: 3, minSizes: [{ w: 4, h: 3 }] });
  });
});

describe('floorPresetsFor', () => {
  it('offers each allowed footprint that is not already a preset, smallest first', () => {
    expect(floorPresetsFor([{ w: 12, h: 5 }, { w: 9, h: 7 }, { w: 6, h: 9 }]).map(p => p.description)).toEqual(['6x9', '12x5', '9x7']);
    expect(floorPresetsFor([{ w: 12, h: 8 }, { w: 16, h: 10 }])).toEqual([]);
  });

  it('gives each a unique id and its size, so choosing it sets exactly that size', () => {
    const [p] = floorPresetsFor([{ w: 12, h: 5 }]);
    expect(p).toMatchObject({ id: 'floor-12x5', gridW: 12, gridH: 5 });
  });
});

describe('adjusting to the pixel floors when the screen size changes', () => {
  const tiles = (over: Partial<LayoutSource> = {}): LayoutSource => ({
    id: 't', grid_x: 0, grid_y: 0, grid_w: 12, grid_h: 6, grid_min_w: 6, grid_min_h: 5,
    grid_min_sizes: '[{"w":12,"h":5},{"w":9,"h":7},{"w":6,"h":9}]', ...over,
  });

  it('leaves a widget that already meets the floor alone', () => {
    const item = layoutForBreakpoint([tiles()], 'lg')[0];
    expect(item).toMatchObject({ w: 12, h: 6 });
    expect(item.adjusted).toBeUndefined();
  });

  it('makes a widget larger on a smaller screen, where the scaled columns are fewer pixels than it needs', () => {
    // 12 of 48 columns scale to 6 of 24 on a tablet: about 185 px, below the 290 px the widget needs.
    const item = layoutForBreakpoint([tiles()], 'sm')[0];
    expect(item.adjusted).toBe(true);
    // it grows to the nearest allowed shape (here the narrower, taller one), not necessarily the widest
    expect(allows(item.minSizes ?? [], item.w, item.h)).toBe(true);
    expect(item.x + item.w).toBeLessThanOrEqual(GRID_COLS.sm);
  });

  it('adjusts a size saved for a larger screen to the screen being shown', () => {
    const item = layoutForBreakpoint([tiles({ layouts: { md: { x: 30, y: 0, w: 4, h: 3 } } })], 'md')[0];
    expect(item.adjusted).toBe(true);
    expect(item.x + item.w).toBeLessThanOrEqual(GRID_COLS.md);
    expect(item.w * 1).toBeGreaterThanOrEqual(6);
  });

  it('raises a stacked widget that is shorter than its floor', () => {
    const item = layoutForBreakpoint([tiles({ layouts: { xxs: { x: 0, y: 0, w: 4, h: 2 } } })], 'xxs')[0];
    expect(item.adjusted).toBe(true);
    expect(item.h).toBeGreaterThanOrEqual(5);
  });

  it('flags nothing adjusted on an extra-wide screen, where the same widget has more room than it needs', () => {
    expect(layoutForBreakpoint([tiles()], 'xxl')[0].adjusted).toBeUndefined();
  });
});
