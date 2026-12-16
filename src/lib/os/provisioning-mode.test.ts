import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  config: {} as Record<string, string | null>,
  fail: false,
  writes: [] as [string, string][],
}));

vi.mock('@/lib/db/migrations', () => ({
  getConfig: async (key: string) => {
    if (h.fail) throw new Error('database unavailable');
    return h.config[key] ?? null;
  },
  setConfig: async (key: string, value: string) => {
    h.writes.push([key, value]);
    h.config[key] = value;
  },
}));

import {
  DEFAULT_PROVISIONING_MODE, PROVISIONING_MODE_KEY, getProvisioningMode, packageOnlyProvisioning,
  provisioningModeFor, provisioningModeFromConfig, setProvisioningMode,
} from './provisioning-mode';

beforeEach(() => {
  h.config = {};
  h.fail = false;
  h.writes = [];
});

describe('the provisioning mode flag', () => {
  it('defaults to legacy and treats an unknown value as legacy', async () => {
    expect(DEFAULT_PROVISIONING_MODE).toBe('legacy');
    expect(await getProvisioningMode()).toBe('legacy');
    for (const value of [undefined, null, '', 'legacy', 'nope', 'PACKAGE']) {
      expect(provisioningModeFromConfig(value), String(value)).toBe('legacy');
    }
    expect(provisioningModeFromConfig('package')).toBe('package');
  });

  it('reads the stored package value', async () => {
    h.config[PROVISIONING_MODE_KEY] = 'package';
    expect(await getProvisioningMode()).toBe('package');
  });

  it('falls back to legacy when the database cannot be read', async () => {
    h.fail = true;
    expect(await getProvisioningMode()).toBe('legacy');
  });

  it('writes the chosen value to app_config', async () => {
    await setProvisioningMode('package');
    expect(h.writes).toEqual([[PROVISIONING_MODE_KEY, 'package']]);
    expect(await getProvisioningMode()).toBe('package');
  });
});

describe('the platform can force the package path', () => {
  it('only marks a package whose privileged account is the admin login', () => {
    expect(packageOnlyProvisioning('unraid')).toBe(true);
    expect(packageOnlyProvisioning('linux')).toBe(false);
    expect(packageOnlyProvisioning('freebsd')).toBe(false);
    expect(packageOnlyProvisioning('windows')).toBe(false);
    expect(packageOnlyProvisioning(null)).toBe(false);
    expect(packageOnlyProvisioning('not-a-platform')).toBe(false);
  });

  it('uses the package path for Unraid whatever the stored mode says', async () => {
    expect(await provisioningModeFor('unraid')).toBe('package');
    h.config[PROVISIONING_MODE_KEY] = 'legacy';
    expect(await provisioningModeFor('unraid')).toBe('package');
    h.fail = true;
    expect(await provisioningModeFor('unraid')).toBe('package');
  });

  it('leaves every other platform on the stored mode', async () => {
    expect(await provisioningModeFor('linux')).toBe('legacy');
    expect(await provisioningModeFor(undefined)).toBe('legacy');
    h.config[PROVISIONING_MODE_KEY] = 'package';
    expect(await provisioningModeFor('linux')).toBe('package');
    expect(await provisioningModeFor('freebsd')).toBe('package');
  });
});
