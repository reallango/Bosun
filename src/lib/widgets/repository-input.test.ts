import { describe, expect, it } from 'vitest';
import { normalizeRepositoryInput, parseGithubRepo, parseRepositoryFile, validatePath, validateRef } from './repository-input';

describe('widget repository input', () => {
  it('accepts owner/name and github.com URLs, and rejects other hosts', () => {
    expect(parseGithubRepo('reallango/Bosun')).toBe('reallango/Bosun');
    expect(parseGithubRepo('https://github.com/reallango/Bosun.git')).toBe('reallango/Bosun');
    expect(parseGithubRepo('github.com/owner/name')).toBe('owner/name');
    expect(parseGithubRepo('https://gitlab.com/owner/name')).toBeNull();
    expect(parseGithubRepo('../owner/name')).toBeNull();
  });

  it('rejects unsafe paths and branches', () => {
    expect(validatePath('widgets')).toBeNull();
    expect(validatePath('packages/widgets')).toBeNull();
    expect(validatePath('/widgets')).toMatch(/relative/);
    expect(validatePath('widgets/../etc')).toMatch(/\.\./);
    expect(validateRef('main')).toBeNull();
    expect(validateRef('release/next')).toBeNull();
    expect(validateRef('../main')).toMatch(/\.\./);
    expect(validateRef('/main')).toMatch(/leading/);
  });

  it('normalizes a manual row with defaults', () => {
    expect(normalizeRepositoryInput({ name: ' Extra ', repo: 'https://github.com/acme/widgets', path: '', stableRef: '', devRef: '' }))
      .toEqual({ ok: true, value: { name: 'Extra', repo: 'acme/widgets', path: 'widgets', stableRef: 'main', devRef: 'dev' } });
  });

  it('parses a file with names, optional fields, comments and per-line errors', () => {
    const preview = parseRepositoryFile(`
# name = repo path stable dev
Acme = https://github.com/acme/widgets packages main dev
reallango/Bosun
Bad = https://gitlab.com/acme/widgets
Acme again = acme/widgets
dup = acme/widgets
too = acme/widgets packages main dev extra
`);
    expect(preview.rows).toEqual([
      { name: 'Acme', repo: 'acme/widgets', path: 'packages', stableRef: 'main', devRef: 'dev' },
      { name: 'reallango/Bosun', repo: 'reallango/Bosun', path: 'widgets', stableRef: 'main', devRef: 'dev' },
    ]);
    expect(preview.errors.map(e => e.line)).toEqual([5, 6, 7, 8]);
    expect(preview.errors[0].error).toMatch(/owner\/name|github\.com/);
    expect(preview.errors[1].error).toMatch(/duplicate/);
    expect(preview.errors[2].error).toMatch(/duplicate/);
    expect(preview.errors[3].error).toMatch(/too many fields/);
  });
});
