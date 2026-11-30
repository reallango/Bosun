import { describe, expect, it } from 'vitest';
import { CHART_HEIGHT_FLOOR, chartHeightFor } from './chart-height';

describe('chartHeightFor', () => {
  it('fills the body under the controls for one chart', () => {
    expect(chartHeightFor(200, 1)).toBe(180);
    expect(chartHeightFor(400, 1)).toBe(380);
  });

  it('shares the space between unit groups and keeps their legends', () => {
    expect(chartHeightFor(200, 2)).toBe(76);
    expect(chartHeightFor(500, 3)).toBe(141);
  });

  it('never goes below the floor, even before the body has been measured', () => {
    expect(chartHeightFor(0, 1)).toBe(CHART_HEIGHT_FLOOR);
    expect(chartHeightFor(100, 2)).toBe(CHART_HEIGHT_FLOOR);
    expect(chartHeightFor(150, 3)).toBe(CHART_HEIGHT_FLOOR);
  });

  it('treats a missing or nonsensical group count as one chart', () => {
    expect(chartHeightFor(200, 0)).toBe(180);
    expect(chartHeightFor(200, Number.NaN)).toBe(180);
  });
});
