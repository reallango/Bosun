import { describe, it, expect } from 'vitest';
import { checkVersion, compareVersions, suggestedVersion, validVersion } from '../scripts/version-check.mjs';

describe('release version check', () => {
  it('accepts semver and rejects anything else', () => {
    expect(validVersion('0.2.0')).toBe('0.2.0');
    expect(validVersion(' 1.2.3-rc.1 ')).toBe('1.2.3-rc.1');
    expect(validVersion('v0.2.0')).toBeNull();
    expect(validVersion('0.2')).toBeNull();
    expect(validVersion('01.2.3')).toBeNull();
    expect(validVersion(undefined)).toBeNull();
  });

  it('orders prereleases and release versions', () => {
    expect(compareVersions('0.2.0', '0.1.9')).toBe(1);
    expect(compareVersions('0.1.0', '0.1.0')).toBe(0);
    expect(compareVersions('0.1.0-rc.1', '0.1.0')).toBe(-1);
    expect(compareVersions('0.1.0-rc.2', '0.1.0-rc.1')).toBe(1);
    expect(suggestedVersion('0.1.0')).toBe('0.2.0');
  });

  it('requires the head version to be greater than the base', () => {
    expect(checkVersion('0.2.0', '0.1.0', 'main')).toMatchObject({ ok: true });
    expect(checkVersion('0.1.0', '0.1.0', 'main')).toMatchObject({ ok: false, message: expect.stringContaining('not greater') });
    expect(checkVersion('0.0.9', '0.1.0', 'main')).toMatchObject({ ok: false });
    expect(checkVersion('0.2.0', '0.1.0', 'main').message).toContain('greater than main');
  });

  it('rejects invalid versions and names what to bump to', () => {
    expect(checkVersion('v0.2.0', '0.1.0', 'main')).toMatchObject({ ok: false, message: expect.stringContaining('not valid semver') });
    const r = checkVersion('0.1.0', '0.1.0', 'main');
    expect(r.ok).toBe(false);
    expect(r.message).toContain('0.1.0');
    expect(r.message).toContain('0.2.0');
  });
});
