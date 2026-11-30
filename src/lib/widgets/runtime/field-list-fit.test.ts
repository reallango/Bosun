import { describe, expect, it } from 'vitest';
import { FIELD_FIT_TOLERANCE_PX, fieldListFit } from './field-list-fit';

describe('field list fit', () => {
  it('keeps the natural line, bar and gap when they fit', () => {
    const fit = fieldListFit(3, 1, 100);
    expect(fit).toMatchObject({ gapPx: 6, lineHeightPx: 16, barHeightPx: 6, scroll: false, contentHeightPx: 66 });
  });

  it('shrinks the gap, then the line, before it uses the floor', () => {
    const fit = fieldListFit(10, 3, 174);
    expect(fit.scroll).toBe(false);
    expect(fit.gapPx).toBe(1);
    expect(fit.lineHeightPx).toBe(14);
    expect(fit.barHeightPx).toBe(6);
    expect(fit.contentHeightPx).toBeLessThanOrEqual(174 + FIELD_FIT_TOLERANCE_PX);
  });

  it('shrinks the bar too when the line floor is still too tall', () => {
    const fit = fieldListFit(10, 3, 135);
    expect(fit.scroll).toBe(false);
    expect(fit.gapPx).toBe(1);
    expect(fit.lineHeightPx).toBe(12);
    expect(fit.barHeightPx).toBeLessThan(6);
    expect(fit.contentHeightPx).toBeLessThanOrEqual(135 + FIELD_FIT_TOLERANCE_PX);
  });

  it('scrolls only when even the floor does not fit', () => {
    const fit = fieldListFit(10, 3, 120);
    expect(fit).toMatchObject({ gapPx: 1, lineHeightPx: 12, barHeightPx: 2, scroll: true });
    expect(fit.contentHeightPx).toBeGreaterThan(120 + FIELD_FIT_TOLERANCE_PX);
  });

  it('does not scroll for sub-pixel rounding within the tolerance', () => {
    const fit = fieldListFit(2, 0, 36);
    expect(fit.contentHeightPx).toBe(38);
    expect(fit.scroll).toBe(false);
  });

  it('keeps the reading size before measurement and for an empty list', () => {
    expect(fieldListFit(4, 2, 0)).toMatchObject({ gapPx: 6, lineHeightPx: 16, barHeightPx: 6, scroll: false });
    expect(fieldListFit(0, 0, 20)).toMatchObject({ rows: 0, contentHeightPx: 0, scroll: false });
  });
});
