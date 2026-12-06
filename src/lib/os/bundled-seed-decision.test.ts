import { describe, it, expect } from 'vitest';
import { seedDecision, seedContentChanged } from './bundled-seed';
import type { ImageOsPackage } from './loader';

const image = (version: string, contentHash: string): ImageOsPackage => ({
  id: 'linux', dir: '/image/linux', manifest: { version } as ImageOsPackage['manifest'], contentHash,
});

describe('OS bundled seed content change', () => {
  it('refreshes an equal-version bundled copy whose stored content hash differs', () => {
    expect(seedContentChanged(image('1.1.0', 'new'), { source: 'bundled', version: '1.1.0', contentHash: 'old' })).toBe(true);
    expect(seedContentChanged(image('1.1.0', 'new'), { source: 'bundled', version: '1.1.0', contentHash: null })).toBe(true);
  });

  it('does nothing when the content matches or the version differs', () => {
    expect(seedContentChanged(image('1.1.0', 'same'), { source: 'bundled', version: '1.1.0', contentHash: 'same' })).toBe(false);
    expect(seedContentChanged(image('1.1.0', 'new'), { source: 'bundled', version: '1.0.0', contentHash: 'old' })).toBe(false);
    expect(seedContentChanged(image('1.1.0', 'new'), null)).toBe(false);
  });

  it('never touches an admin upload, even at the same version', () => {
    expect(seedContentChanged(image('1.1.0', 'new'), { source: 'upload', version: '1.1.0', contentHash: 'old' })).toBe(false);
    expect(seedContentChanged(image('1.1.0', 'new'), { source: 'github', version: '1.1.0', contentHash: 'old' })).toBe(false);
  });
});

describe('OS bundled seed decision', () => {
  it('installs a built-in that is missing', () => {
    expect(seedDecision('1.1.0', null)).toBe('install');
  });

  it('upgrades a bundled package from an older version', () => {
    expect(seedDecision('1.1.0', { source: 'bundled', version: '1.0.0' })).toBe('upgrade');
  });

  it('skips the same or a newer version, so it never downgrades', () => {
    expect(seedDecision('1.0.0', { source: 'bundled', version: '1.0.0' })).toBe('skip');
    expect(seedDecision('1.0.0', { source: 'bundled', version: '1.1.0' })).toBe('skip');
  });

  it('leaves an admin upload untouched, even when the image ships a newer version', () => {
    expect(seedDecision('1.1.0', { source: 'upload', version: '1.0.0' })).toBe('skip');
    expect(seedDecision('1.1.0', { source: 'upload', version: '1.2.0' })).toBe('skip');
  });

  it('defers a version above the lowest voter level', () => {
    expect(seedDecision('1.1.0', null, { minimum: 2, requiresApi: 3 })).toBe('defer');
    expect(seedDecision('1.1.0', { source: 'bundled', version: '1.0.0' }, { minimum: 2, requiresApi: 3 })).toBe('defer');
  });

  it('counts an unknown level as level 0', () => {
    expect(seedDecision('1.1.0', null, { minimum: null, requiresApi: 1 })).toBe('defer');
    expect(seedDecision('1.1.0', null, { minimum: 0, requiresApi: 1 })).toBe('defer');
  });

  it('installs or upgrades once every voter is at the level', () => {
    expect(seedDecision('1.1.0', null, { minimum: 3, requiresApi: 3 })).toBe('install');
    expect(seedDecision('1.1.0', { source: 'bundled', version: '1.0.0' }, { minimum: 3, requiresApi: 3 })).toBe('upgrade');
  });

  it('is not deferred when nothing would be written anyway', () => {
    expect(seedDecision('1.0.0', { source: 'bundled', version: '1.0.0' }, { minimum: 1, requiresApi: 3 })).toBe('skip');
  });
});
