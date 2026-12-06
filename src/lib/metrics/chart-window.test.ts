import { describe, expect, it } from 'vitest';
import { normalizeWindow, selectedWindow, timeAtX, xTickFractions, yTickGaps } from './chart-window';

describe('chart pointer math', () => {
  it('maps a pointer inside the plot to a time', () => {
    expect(timeAtX(44, 44, 500, 1000, 5000)).toBe(1000);
    expect(timeAtX(294, 44, 500, 1000, 5000)).toBe(3500);
    expect(timeAtX(544, 44, 500, 1000, 5000)).toBe(6000);
  });

  it('orders a drag and ignores a click', () => {
    expect(normalizeWindow(900, 700)).toEqual({ from: 700, to: 900 });
    expect(normalizeWindow(700, 704)).toBeNull();
  });

  it('turns a drag into a smaller window, even when the chart is already zoomed', () => {
    expect(selectedWindow(44, 544, 44, 500, 1000, 5000)).toEqual({ from: 1000, to: 6000 });
    // A 10-hour window zoomed to the middle 2 hours; another drag narrows it again.
    expect(selectedWindow(194, 294, 44, 500, 0, 36000)).toEqual({ from: 10800, to: 18000 });
    expect(selectedWindow(100, 105, 44, 500, 0, 36000)).toBeNull();
    expect(selectedWindow(544, 44, 44, 500, 1000, 5000)).toEqual({ from: 1000, to: 6000 });
  });

  it('uses fewer x labels as the plot gets narrower', () => {
    expect(xTickFractions(80)).toEqual([1]);
    expect(xTickFractions(120)).toEqual([0, 1]);
    expect(xTickFractions(300)).toEqual([0, 0.5, 1]);
    expect(xTickFractions(600)).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });

  it('uses fewer y labels as the plot gets shorter', () => {
    expect(yTickGaps(30)).toBe(1);
    expect(yTickGaps(54)).toBe(3);
    expect(yTickGaps(180)).toBe(4);
  });
});
