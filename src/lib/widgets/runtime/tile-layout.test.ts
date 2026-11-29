import { describe, it, expect } from 'vitest';
import { tileLayout, labelLinePx, HORIZONTAL_ASPECT, CARD_NORMAL_CHROME_PX, shortCardFromOuter } from './tile-layout';
import { balancedArrangement, predictedTileValuePx } from './arrangement';
import { fitTileValues } from './sizing';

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
