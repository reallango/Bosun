import { describe, expect, it } from 'vitest';
import { isDifferentRepository, sameOrigin } from './package-store';
import { BUILTIN_REPO, packageRepository } from './package-repository';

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

  it('flags an installed package from another repository, including a bundled one', () => {
    expect(isDifferentRepository({ source: 'github', sourceRepo: 'acme/widgets' }, 'reallango/Bosun')).toBe(true);
    expect(isDifferentRepository({ source: 'github', sourceRepo: 'reallango/Bosun' }, 'reallango/Bosun')).toBe(false);
    expect(isDifferentRepository({ source: 'bundled' }, 'reallango/Bosun')).toBe(false);
    expect(isDifferentRepository({ source: 'bundled' }, 'acme/widgets')).toBe(true);
    expect(isDifferentRepository({ source: 'upload' }, 'reallango/Bosun')).toBe(false);
    expect(isDifferentRepository(null, 'reallango/Bosun')).toBe(false);
  });

  it('maps bundled packages to the built-in repository and uploads to none', () => {
    expect(packageRepository({ source: 'bundled' })).toBe(BUILTIN_REPO);
    expect(packageRepository({ source: 'github' })).toBe(BUILTIN_REPO);
    expect(packageRepository({ source: 'github', sourceRepo: 'acme/widgets' })).toBe('acme/widgets');
    expect(packageRepository({ source: 'upload' })).toBeNull();
  });
});
