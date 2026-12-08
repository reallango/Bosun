import { afterEach, describe, expect, it } from 'vitest';
import { appVersion } from './version';

const KEYS = ['BOSUN_VERSION', 'npm_package_version'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('appVersion', () => {
  it('reports the image version, not a made-up default, when the container was not started by npm', () => {
    process.env.BOSUN_VERSION = '0.2.2';
    delete process.env.npm_package_version;
    expect(appVersion()).toBe('0.2.2');
  });

  it('falls back to the npm package version, then to "unknown"', () => {
    delete process.env.BOSUN_VERSION;
    process.env.npm_package_version = '0.3.0';
    expect(appVersion()).toBe('0.3.0');
    delete process.env.npm_package_version;
    expect(appVersion()).toBe('unknown');
  });

  it('ignores a value that is not a version', () => {
    process.env.BOSUN_VERSION = 'latest';
    process.env.npm_package_version = '0.3.0';
    expect(appVersion()).toBe('0.3.0');
  });
});
