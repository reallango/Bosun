import { describe, expect, it } from 'vitest';
import { applyStored, EMPTY_STORED, storedEntries } from './stored-display';
import type { ScreenSpec } from './spec-screens';

describe('stored screen datasets', () => {
  it('builds one request entry per dataset, with the arguments its context gives', () => {
    const screen = {
      kind: 'page', title: 't', size: 'lg', blocks: [],
      load: {
        containers: { dataset: 'containers', args: { name: 'data.name', fixed: 'literal:all' } },
        images: { dataset: 'images', args: {} },
      },
    } as unknown as ScreenSpec;
    expect(storedEntries(screen, { data: { name: 'web' } } as never)).toEqual([
      { alias: 'containers', dataset: 'containers', args: { name: 'web', fixed: 'all' } },
      { alias: 'images', dataset: 'images', args: {} },
    ]);
  });

  it('shows a batch at once, with the newest collection time', () => {
    const state = applyStored(EMPTY_STORED, {
      a: { data: [1], collectedAt: '2026-01-01T00:00:00.000Z' },
      b: { data: [2], collectedAt: '2026-01-03T00:00:00.000Z' },
    });
    expect(state.datasets).toEqual({ a: [1], b: [2] });
    expect(state.loadedAt).toBe(Date.parse('2026-01-03T00:00:00.000Z'));
  });

  it('keeps datasets that arrive one at a time and what was already shown', () => {
    let state = applyStored(EMPTY_STORED, { a: { data: [1] } });
    state = applyStored(state, { b: { data: [2] } });
    expect(state.datasets).toEqual({ a: [1], b: [2] });
    // A later batch that does not mention `a` leaves it as it was.
    state = applyStored(state, { b: { data: [3] } });
    expect(state.datasets).toEqual({ a: [1], b: [3] });
  });

  it('ignores missing results and unusable collection times', () => {
    const state = applyStored({ datasets: { a: [1] }, loadedAt: 5 }, { b: undefined, c: { data: [3], collectedAt: 'not a date' } });
    expect(state.datasets).toEqual({ a: [1], c: [3] });
    expect(state.loadedAt).toBe(5);
  });
});
