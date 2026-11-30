import { describe, expect, it } from 'vitest';
import { meterColumnLayout } from './meter-columns';

describe('meter column sizing', () => {
  it('uses more columns when the width allows, before it uses more rows', () => {
    const one = meterColumnLayout(12, 120, 200);
    const two = meterColumnLayout(12, 300, 200);
    expect(one.columns).toBe(1);
    expect(one.rows).toBe(12);
    expect(two.columns).toBe(2);
    expect(two.rows).toBe(6);
  });

  it('shrinks the row pitch, font, bar and gap before scrolling', () => {
    const layout = meterColumnLayout(12, 120, 200);
    expect(layout.scroll).toBe(false);
    expect(layout.rowPitch).toBeGreaterThan(10);
    expect(layout.fontPx).toBeGreaterThanOrEqual(8.8);
    expect(layout.barPx).toBeGreaterThanOrEqual(2);
  });

  it('fits the font to the list box instead of the whole widget', () => {
    const four = meterColumnLayout(4, 99, 66);
    expect(four.scroll).toBe(false);
    expect(four.fontPx).toBeLessThanOrEqual(14);
    expect(four.fontPx).toBeLessThanOrEqual(four.rowPitch);
    const twelve = meterColumnLayout(12, 99, 66);
    expect(twelve.scroll).toBe(true);
  });

  it('scrolls only when even the floor does not fit, and never grows a bar past the old maximum', () => {
    const tight = meterColumnLayout(12, 120, 100);
    expect(tight.scroll).toBe(true);
    expect(tight.fontPx).toBe(8.8);
    expect(tight.barPx).toBe(2);
    const roomy = meterColumnLayout(2, 120, 400);
    expect(roomy.scroll).toBe(false);
    expect(roomy.barPx).toBeLessThanOrEqual(12.8);
    expect(roomy.fontPx).toBeLessThanOrEqual(13.6);
  });

  it('keeps one column and no scroll for an empty list', () => {
    expect(meterColumnLayout(0, 300, 200)).toMatchObject({ columns: 1, rows: 0, scroll: false });
  });
});
