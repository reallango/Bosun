import { describe, expect, it } from 'vitest';
import { isDifferentRepository, sameOrigin } from './package-store';

describe('widget package origins', () => {
  it('keeps secrets within one repository and author', () => {
    expect(sameOrigin(
      { source: 'github', author: 'Bosun', sourceRepo: 'reallango/Bosun' },
      { source: 'github', author: 'Bosun', sourceRepo: 'reallango/Bosun' },
    )).toBe(true);
    expect(sameOrigin(
      { source: 'github', author: 'Bosun', sourceRepo: 'reallango/Bosun' },
      { source: 'github', author: 'Bosun', sourceRepo: 'acme/widgets' },
    )).toBe(false);
  });

  it('treats the bundled built-in packages as the Bosun repository', () => {
    expect(sameOrigin({ source: 'bundled', author: 'Bosun' }, { source: 'github', author: 'Bosun', sourceRepo: 'reallango/Bosun' })).toBe(true);
    expect(sameOrigin({ source: 'bundled', author: 'Bosun' }, { source: 'github', author: 'Bosun', sourceRepo: 'acme/widgets' })).toBe(false);
  });

  it('never treats a zip upload as a repository package', () => {
    expect(sameOrigin({ source: 'upload', author: 'Bosun' }, { source: 'github', author: 'Bosun', sourceRepo: 'reallango/Bosun' })).toBe(false);
  });

  it('flags an installed GitHub package from another repository', () => {
    expect(isDifferentRepository({ source: 'github', sourceRepo: 'acme/widgets' }, 'reallango/Bosun')).toBe(true);
    expect(isDifferentRepository({ source: 'github', sourceRepo: 'reallango/Bosun' }, 'reallango/Bosun')).toBe(false);
    expect(isDifferentRepository({ source: 'bundled' }, 'reallango/Bosun')).toBe(false);
    expect(isDifferentRepository({ source: 'upload' }, 'reallango/Bosun')).toBe(false);
    expect(isDifferentRepository(null, 'reallango/Bosun')).toBe(false);
  });
});
