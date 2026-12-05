import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const linux = require('../collect/linux');
const windows = require('../collect/windows');
const { readOsFile } = require('./loader');
const { getAdapter } = require('./registry');

/**
 * The probe scripts moved out of linux.js / windows.js into package files. Until phase 7 removes the legacy
 * modules they are the oracle: these tests fail if the two copies drift.
 */
describe('probe files match the legacy scripts exactly', () => {
  it('Linux probes.sh is byte-identical to linux.SCRIPT', () => {
    expect(readOsFile('linux', 'collect/probes.sh')).toBe(linux.SCRIPT);
  });

  it('Windows probes.ps1 is byte-identical to windows.SCRIPT', () => {
    expect(readOsFile('windows', 'collect/probes.ps1')).toBe(windows.SCRIPT);
  });

  it('the package path builds the same invocation as the legacy path for every tier probe list', () => {
    for (const id of ['linux', 'windows']) {
      const adapter = getAdapter(id);
      const tiers = adapter.collector.tiers as Array<{ probes: string[] }>;
      const lists = [...tiers.map(t => t.probes), Array.from(new Set<string>(tiers.flatMap(t => t.probes)))];
      for (const probes of lists) {
        expect(adapter.collector.buildInvocation(probes)).toEqual(adapter.collector.legacy!.buildInvocation(probes));
      }
    }
  });

  it('both paths drop a probe name that is not allowed on the command line', () => {
    const probes = ['stat', 'mem; rm -rf /'];
    for (const id of ['linux', 'windows']) {
      const adapter = getAdapter(id);
      expect(adapter.collector.buildInvocation(probes)).toEqual(adapter.collector.legacy!.buildInvocation(probes));
    }
  });

  it('names the package probe file and normalizer in the manifest', () => {
    expect(getAdapter('linux').manifest.collector).toMatchObject({ probes: 'collect/probes.sh', normalizer: 'linux-proc' });
    expect(getAdapter('windows').manifest.collector).toMatchObject({ probes: 'collect/probes.ps1', normalizer: 'windows-cim' });
  });
});
