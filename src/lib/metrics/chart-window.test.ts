import { describe, expect, it } from 'vitest';
import { normalizeWindow, timeAtX, xTickFractions } from './chart-window';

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

  it('uses fewer x labels as the plot gets narrower', () => {
    expect(xTickFractions(120)).toEqual([0, 1]);
    expect(xTickFractions(300)).toEqual([0, 0.5, 1]);
    expect(xTickFractions(600)).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });
});
