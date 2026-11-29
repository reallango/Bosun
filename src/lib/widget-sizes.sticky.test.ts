import { describe, it, expect } from 'vitest';
import { BREAKPOINT_HYSTERESIS_PX, GRID_BREAKPOINTS, breakpointForWidth, stickyBreakpoint, stickyBreakpoints } from './widget-sizes';

describe('dashboard breakpoints do not flap around a boundary', () => {
  it('picks the plain breakpoint with no history', () => {
    expect(breakpointForWidth(1600)).toBe('xl');
    expect(breakpointForWidth(1599)).toBe('lg');
    expect(stickyBreakpoint(1599, null)).toBe('lg');
  });

  it('keeps the size shown when a scrollbar narrows or widens the page by ~15px (the AI-NUC recording)', () => {
    expect(stickyBreakpoint(1605 - 15, 'xl')).toBe('xl');
    expect(stickyBreakpoint(1590 + 15, 'lg')).toBe('lg');
  });

  it('switches once the width is clearly past the boundary', () => {
    expect(stickyBreakpoint(1600 - BREAKPOINT_HYSTERESIS_PX - 1, 'xl')).toBe('lg');
    expect(stickyBreakpoint(1600 + BREAKPOINT_HYSTERESIS_PX, 'lg')).toBe('xl');
    expect(stickyBreakpoint(700, 'xl')).toBe('xs');
  });

  it('gives the grid thresholds that make its own choice match', () => {
    for (const [width, current] of [[1590, 'xl'], [1610, 'lg'], [1700, 'lg'], [1500, 'xl'], [500, 'sm']] as const) {
      const chosen = stickyBreakpoint(width, current);
      const t = stickyBreakpoints(chosen);
      const gridChoice = (Object.keys(t) as (keyof typeof t)[]).filter(bp => width >= t[bp]).sort((a, b) => t[b] - t[a])[0];
      expect(gridChoice, `${width} from ${current}`).toBe(chosen);
    }
    expect(stickyBreakpoints(null)).toEqual(GRID_BREAKPOINTS);
  });
});
