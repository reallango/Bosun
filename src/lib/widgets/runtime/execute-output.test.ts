import { describe, expect, it } from 'vitest';
import { clipOutput, MAX_OUTPUT } from './execute';

describe('dataset output clipping', () => {
  it('keeps a result that fits untouched', () => {
    expect(clipOutput('{"ok":true}\n')).toBe('{"ok":true}\n');
  });

  it('cuts a huge result at the cap and says it was truncated', () => {
    const out = clipOutput('x'.repeat(MAX_OUTPUT * 2), MAX_OUTPUT);
    expect(out.length).toBeLessThanOrEqual(MAX_OUTPUT);
    expect(out).toContain('[output truncated');
    expect(out.startsWith('x')).toBe(true);
  });

  it('honours a larger per-dataset cap', () => {
    const cap = 8 * 1024 * 1024;
    const out = clipOutput('y'.repeat(cap + 100), cap);
    expect(out.length).toBeGreaterThan(MAX_OUTPUT);
    expect(out).toContain('[output truncated');
  });
});
