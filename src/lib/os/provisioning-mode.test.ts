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
  DEFAULT_PROVISIONING_MODE, PROVISIONING_MODE_KEY, getProvisioningMode, provisioningModeFromConfig, setProvisioningMode,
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
