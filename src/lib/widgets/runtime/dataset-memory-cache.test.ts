import { describe, expect, it } from 'vitest';
import { getCachedDataset, invalidateDatasetCache, putCachedDataset } from './dataset-memory-cache';

describe('the in-process dataset cache', () => {
  it('keeps a value under its key', () => {
    putCachedDataset('s1|docker|updates|{}', [1], 10);
    expect(getCachedDataset('s1|docker|updates|{}')).toEqual({ at: 10, value: [1] });
  });

  it('drops every argument variant of the named datasets, and nothing else', () => {
    putCachedDataset('s2|docker|updates|{"a":1}', 'one', 1);
    putCachedDataset('s2|docker|updates|{"a":2}', 'two', 1);
    putCachedDataset('s2|docker|updates_summary|{}', 'summary', 1);
    putCachedDataset('s2|docker|containers|{}', 'containers', 1);
    putCachedDataset('s3|docker|updates|{}', 'other server', 1);
    invalidateDatasetCache('s2', 'docker', ['updates']);
    expect(getCachedDataset('s2|docker|updates|{"a":1}')).toBeUndefined();
    expect(getCachedDataset('s2|docker|updates|{"a":2}')).toBeUndefined();
    expect(getCachedDataset('s2|docker|updates_summary|{}')).toEqual({ at: 1, value: 'summary' });
    expect(getCachedDataset('s2|docker|containers|{}')).toEqual({ at: 1, value: 'containers' });
    expect(getCachedDataset('s3|docker|updates|{}')).toEqual({ at: 1, value: 'other server' });
  });

  it('does nothing without dataset ids', () => {
    putCachedDataset('s4|docker|updates|{}', 'kept', 1);
    invalidateDatasetCache('s4', 'docker', []);
    expect(getCachedDataset('s4|docker|updates|{}')).toEqual({ at: 1, value: 'kept' });
  });
});
