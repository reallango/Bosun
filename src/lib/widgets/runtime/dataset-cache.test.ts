import { describe, expect, it } from 'vitest';
import { datasetCacheKey } from './dataset-cache';

describe('dataset cache key', () => {
  it('is stable across argument key order', () => {
    expect(datasetCacheKey('s1', 'docker', 'containers', { name: 'web', kind: 'container' }))
      .toBe(datasetCacheKey('s1', 'docker', 'containers', { kind: 'container', name: 'web' }));
  });

  it('separates servers, widget types, datasets and arguments', () => {
    const base = datasetCacheKey('s1', 'docker', 'containers', { name: 'web' });
    expect(datasetCacheKey('s2', 'docker', 'containers', { name: 'web' })).not.toBe(base);
    expect(datasetCacheKey('s1', 'other', 'containers', { name: 'web' })).not.toBe(base);
    expect(datasetCacheKey('s1', 'docker', 'images', { name: 'web' })).not.toBe(base);
    expect(datasetCacheKey('s1', 'docker', 'containers', { name: 'db' })).not.toBe(base);
  });
});
