import { describe, it, expect } from 'vitest';
import {
  allows, dedupe, dominates, draggedDimension, effectiveMinSizes, loosest, minSizesProblem,
  nearestAllowed, readMinSizes, scaleOptions,
} from './min-sizes';

const options = [{ w: 6, h: 4 }, { w: 3, h: 7 }];

describe('allows and loosest', () => {
  it('allows a size that reaches one option in both dimensions', () => {
    expect(allows(options, 6, 4)).toBe(true);
    expect(allows(options, 3, 7)).toBe(true);
    expect(allows(options, 8, 4)).toBe(true);
    expect(allows(options, 3, 4)).toBe(false);
    expect(allows(options, 6, 3)).toBe(false);
    expect(allows([], 1, 1)).toBe(true);
  });

  it('uses the component-wise minimum as the grid floor', () => {
    expect(loosest(options)).toEqual({ w: 3, h: 4 });
    expect(loosest([])).toBeNull();
  });
});

describe('nearestAllowed', () => {
  it('keeps an allowed size exactly as it is', () => {
    expect(nearestAllowed(options, 8, 5)).toEqual({ w: 8, h: 5 });
  });

  it('grows the least area to reach an allowed shape', () => {
    expect(nearestAllowed(options, 4, 5)).toEqual({ w: 4, h: 7 });
    expect(nearestAllowed(options, 5, 3)).toEqual({ w: 6, h: 4 });
  });

  it('breaks an area tie by keeping the dimension being dragged', () => {
    const tie = [{ w: 6, h: 4 }, { w: 4, h: 6 }];
    // 5x5 reaches both 6x5 and 5x6 for the same added area.
    expect(nearestAllowed(tie, 5, 5, 'w')).toEqual({ w: 5, h: 6 });
    expect(nearestAllowed(tie, 5, 5, 'h')).toEqual({ w: 6, h: 5 });
    expect(draggedDimension({ w: 4, h: 5 }, { w: 6, h: 5 })).toBe('w');
    expect(draggedDimension({ w: 5, h: 4 }, { w: 5, h: 7 })).toBe('h');
  });
});

describe('scaleOptions', () => {
  it('scales widths to the breakpoint and leaves heights alone', () => {
    expect(scaleOptions(options, 48)).toEqual(options);
    expect(scaleOptions(options, 24)).toEqual([{ w: 4, h: 4 }, { w: 2, h: 7 }]);
    expect(scaleOptions([{ w: 6, h: 4 }, { w: 3, h: 7 }], 40)).toEqual([{ w: 6, h: 4 }, { w: 4, h: 7 }]);
    expect(scaleOptions([{ w: 5, h: 4 }], 40)).toEqual([{ w: 6, h: 4 }]);
    expect(scaleOptions([{ w: 5, h: 4 }], 48)).toEqual([{ w: 5, h: 4 }]);
    expect(scaleOptions(options, 60)).toEqual([{ w: 8, h: 4 }, { w: 4, h: 7 }]);
  });

  it('never leaves a width below one column and folds shapes that become redundant', () => {
    const narrow = scaleOptions(options, 1);
    // 6 and 3 both become one column; 1x4 dominates 1x7, so only the shorter one remains.
    expect(narrow).toEqual([{ w: 1, h: 4 }]);
  });
});

describe('dominance and dedupe', () => {
  it('detects a redundant entry', () => {
    expect(dominates({ w: 6, h: 5 }, { w: 4, h: 5 })).toBe(true);
    expect(dominates({ w: 4, h: 5 }, { w: 6, h: 5 })).toBe(false);
    expect(dedupe([{ w: 4, h: 5 }, { w: 6, h: 5 }, { w: 3, h: 7 }])).toEqual([{ w: 4, h: 5 }, { w: 3, h: 7 }]);
  });
});

describe('effectiveMinSizes', () => {
  const looks = {
    options: [
      { id: 'tiles' },
      { id: 'stack', min_sizes: [{ w: 4, h: 6 }, { w: 8, h: 3 }] },
      { id: 'bars', min_size: { w: 12, h: 2 } },
    ],
  };

  it('lets a look override the widget and falls back to the widget declaration', () => {
    expect(effectiveMinSizes({ min_size: { w: 6, h: 4 } }, looks, 'stack')).toEqual([{ w: 4, h: 6 }, { w: 8, h: 3 }]);
    expect(effectiveMinSizes({ min_size: { w: 6, h: 4 } }, looks, 'bars')).toEqual([{ w: 12, h: 2 }]);
    expect(effectiveMinSizes({ min_size: { w: 6, h: 4 }, min_sizes: options }, looks, 'tiles')).toEqual(options);
  });

  it('keeps working with a one-entry min_size', () => {
    expect(effectiveMinSizes({ min_size: { w: 2, h: 2 } }, undefined, undefined)).toEqual([{ w: 2, h: 2 }]);
  });
});

describe('minSizesProblem', () => {
  it('refuses malformed lists, redundancy, a cap and an unreachable default', () => {
    expect(readMinSizes([])).toBeNull();
    expect(readMinSizes([{ w: 3.5, h: 2.5 }])).toEqual([{ w: 3.5, h: 2.5 }]);
    expect(readMinSizes([{ w: 3.25, h: 2 }])).toBeNull();
    expect(readMinSizes([{ w: 6, h: 4 }, { w: 3, h: 7 }, { w: 1, h: 1 }, { w: 2, h: 2 }, { w: 5, h: 5 }])).toBeNull();
    expect(minSizesProblem(options, { max: { w: 5, h: 4 } })).toMatch(/max_size/);
    expect(minSizesProblem([{ w: 6, h: 4 }, { w: 4, h: 4 }])).toMatch(/redundant/);
    expect(minSizesProblem(options, { defaultSize: { w: 3, h: 4 } })).toMatch(/default_size/);
    expect(minSizesProblem(options, { defaultSize: { w: 3, h: 7 } })).toBeNull();
  });
});
