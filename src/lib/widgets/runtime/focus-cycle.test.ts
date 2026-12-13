import { describe, expect, it } from 'vitest';
import { nextFocusIndex } from './focus-cycle';

describe('nextFocusIndex', () => {
  it('moves forward and wraps at the end', () => {
    expect(nextFocusIndex(0, 3)).toBe(1);
    expect(nextFocusIndex(1, 3)).toBe(2);
    expect(nextFocusIndex(2, 3)).toBe(0);
  });

  it('moves backward and wraps at the start', () => {
    expect(nextFocusIndex(2, 3, true)).toBe(1);
    expect(nextFocusIndex(1, 3, true)).toBe(0);
    expect(nextFocusIndex(0, 3, true)).toBe(2);
  });

  it('stays on the only focusable element', () => {
    expect(nextFocusIndex(0, 1)).toBe(0);
    expect(nextFocusIndex(0, 1, true)).toBe(0);
  });

  it('returns -1 when there is nothing to focus', () => {
    expect(nextFocusIndex(-1, 0)).toBe(-1);
    expect(nextFocusIndex(0, 0, true)).toBe(-1);
  });

  it('enters from outside at the right end', () => {
    expect(nextFocusIndex(-1, 3)).toBe(0);
    expect(nextFocusIndex(-1, 3, true)).toBe(2);
  });
});
