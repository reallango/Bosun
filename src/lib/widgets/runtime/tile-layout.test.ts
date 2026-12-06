import { describe, it, expect } from 'vitest';
import { tileLayout, labelLinePx, subLinePx, LINE_HEIGHT, HORIZONTAL_ASPECT, CARD_NORMAL_CHROME_PX, shortCardFromOuter } from './tile-layout';
import { balancedArrangement, predictedTileValuePx } from './arrangement';
import { fitTileValues } from './sizing';
import { FILL_LABEL, FILL_SUB } from '@/components/widgets/declarative/styles';

const all = { bar: true, trend: true, sub: false };
const px = (css: string) => Number((/([\d.]+)px\)$/.exec(css) ?? [])[1]);

describe('tile layout', () => {
  it('keeps the label and drops the trend line in a short tile, so the value has room', () => {
    const l = tileLayout(150, 60, all);
    expect(l.horizontal).toBe(false);
    expect(l.show.trend).toBe(false);
    expect(l.show.bar).toBe(true);
    expect(l.valueHeight).toBeGreaterThanOrEqual(21);
    // The label line is always counted, so the value never pushes it out.
    expect(l.valueHeight + labelLinePx(150, 60)).toBeLessThanOrEqual(60);
  });

  it('puts a metrics tile of a 285x103 cell side by side, its value no longer squeezing the label out', () => {
    const l = tileLayout(263, 81, all);
    expect(l.horizontal).toBe(true);
    expect(l.valueHeight + labelLinePx(263, 81)).toBeLessThanOrEqual(81);
    expect(l.valueHeight).toBeGreaterThan(30);
  });

  it('drops the bar too when even that leaves no readable value', () => {
    const l = tileLayout(100, 40, all);
    expect(l.show).toMatchObject({ trend: false, bar: false });
  });

  it('keeps every part in a tile with room for them', () => {
    expect(tileLayout(260, 200, { bar: true, trend: true, sub: true }).show).toEqual({ bar: true, trend: true, sub: true });
  });

  it('lays a wide, short tile out side by side, the value sized from the height (16x3 widget, 420x70 cells)', () => {
    const l = tileLayout(398, 48, all);
    expect(398 / 48).toBeGreaterThan(HORIZONTAL_ASPECT);
    expect(l.horizontal).toBe(true);
    expect(l.show.trend).toBe(true);
    expect(l.valueWidth).toBeLessThan(398 / 2);
    const fit = fitTileValues([{ number: '45.3', unit: '%' }], { width: 398, height: 48, valueWidth: l.valueWidth, valueHeight: l.valueHeight });
    expect(px(fit.fontSize)).toBeGreaterThan(16);
    expect(px(fit.fontSize)).toBeLessThanOrEqual(l.valueHeight);
  });

  it('never sizes a value taller than the height it was given', () => {
    const fit = fitTileValues([{ number: '7', unit: '' }], { width: 400, height: 300, valueHeight: 30 });
    expect(px(fit.fontSize)).toBeLessThanOrEqual(30);
  });
});

describe('the arrangement prefers the one that shows the values largest', () => {
  it('gives 5 metric tiles at 12x8 a grid instead of 5 across with ~17px values', () => {
    const a = balancedArrangement(5, 635, 484, 'stat', 8, { valueChars: 5, parts: all });
    expect([2, 3]).toContain(a.cols);
    const across = predictedTileValuePx((635 - 32) / 5, 484, 5, all);
    const arranged = predictedTileValuePx(a.cellWidth, a.cellHeight, 5, all);
    expect(arranged).toBeGreaterThan(across * 1.25);
  });

  it('keeps server summary values readable at 12x8', () => {
    const a = balancedArrangement(5, 635, 484, 'stat', 8, { valueChars: 7, maxCols: 5 });
    expect(a.cols).toBeGreaterThan(1);
    expect(predictedTileValuePx(a.cellWidth, a.cellHeight, 7, all)).toBeGreaterThanOrEqual(14.4);
  });

  it('never lays five tiles out as a single row too short for a readable value', () => {
    // 12 x 6: one row of five would leave each tile ~24px of content, under the label plus the value floor.
    const a = balancedArrangement(5, 635, 262, 'stat', 8, { valueChars: 7, maxCols: 5, minItemWidth: 136, parts: all });
    expect(a.rows).toBeGreaterThan(1);
    expect(predictedTileValuePx(a.cellWidth, a.cellHeight, 7, all)).toBeGreaterThanOrEqual(14.4);
  });

  it('still puts tiles side by side in a wide widget', () => {
    expect(balancedArrangement(4, 800, 200, 'stat', 8, { valueChars: 4, parts: all }).rows).toBe(1);
  });
});

describe('shortCardFromOuter', () => {
  it('decides from the outer height, so the padding it picks cannot flip it back', () => {
    // Content 73px with the normal padding (short), 81px with the tight one: still short, every time.
    const outer = 80 + CARD_NORMAL_CHROME_PX - 7;
    expect(shortCardFromOuter(outer, 80)).toBe(true);
    expect(shortCardFromOuter(80 + CARD_NORMAL_CHROME_PX, 80)).toBe(false);
    expect(shortCardFromOuter(0, 80)).toBe(false);
  });
});

describe('the line heights the layout counts are the ones the CSS sets', () => {
  it('sets the 1.25 line height on the label and sub-line classes', () => {
    expect(LINE_HEIGHT).toBe(1.25);
    expect(FILL_LABEL).toContain('leading-[1.25]');
    expect(FILL_SUB).toContain('leading-[1.25]');
  });

  it('sizes the sub-line from its font (11.2px to 14.4px, times 1.25), not a fixed 16px', () => {
    expect(subLinePx(100, 60)).toBeCloseTo(11.2 * 1.25, 5);
    expect(subLinePx(2000, 2000)).toBeCloseTo(14.4 * 1.25, 5);
    expect(subLinePx(400, 100)).toBeCloseTo(12 * 1.25, 5);
  });

  it('counts the label at the block size it is drawn at (sm 0.85, lg 1.2)', () => {
    const md = labelLinePx(127, 40);
    expect(labelLinePx(127, 40, 1.2)).toBeCloseTo(md * 1.2, 5);
    const lg = tileLayout(127, 40, { bar: false, trend: false, sub: false }, 2, 'lg');
    const base = tileLayout(127, 40, { bar: false, trend: false, sub: false }, 2, 'md');
    expect(lg.valueHeight).toBeLessThan(base.valueHeight);
    expect(lg.valueHeight + labelLinePx(127, 40, 1.2) + 2).toBeCloseTo(40, 5);
  });

  it('never gives the label, value, bar and sub-line more height than the box has', () => {
    const parts = { bar: true, trend: false, sub: true };
    for (const [w, h] of [[279, 56], [212, 49], [580, 110], [580, 122], [150, 90], [400, 300]] as const) {
      const l = tileLayout(w, h, parts, 4);
      const extras = (l.show.bar ? 6 : 0) + (l.show.sub ? subLinePx(w, h) : 0);
      const gaps = 4 * (1 + (l.show.bar ? 1 : 0) + (l.show.sub ? 1 : 0));
      expect(labelLinePx(w, h) + l.valueHeight + extras + gaps).toBeLessThanOrEqual(h + 1e-6);
    }
  });
});
