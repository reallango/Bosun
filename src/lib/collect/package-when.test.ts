import { describe, expect, it } from 'vitest';
import { applies, collectorsFrom, notCollected, sectionFor } from './packages';
import { stateProbesFrom, probeApplies, resolveArgs, configValue } from './package-state';

const files = JSON.stringify({ 'scripts/status.sh': 'echo "{}"\n', 'scripts/status.ps1': 'Write-Output "{}"\n', 'scripts/probe.sh': 'echo "svc.up=true"\n' });
const spec = (when: unknown) => JSON.stringify({
  version: 2,
  scripts: {
    status: { as: 'service', timeoutSec: 30, linux: 'scripts/status.sh', windows: 'scripts/status.ps1', params: { backends: { type: 'string', maxLength: 200 } } },
    probe: { as: 'service', timeoutSec: 30, linux: 'scripts/probe.sh', params: {} },
  },
  state: { script: 'probe', periodSec: 60, fields: { 'svc.up': 'boolean' }, ...(when ? { when } : {}) },
  data: {
    source: 'command', as: 'service', command: '', script: 'status', args: { backends: 'config.vm.usable_csv' },
    parse: 'json', cacheSec: 30, timeoutSec: 30, permission: 'vm.view', ...(when ? { when } : {}),
  },
});
const row = (config: unknown, over: Record<string, unknown> = {}) => ({
  type: 'vm', spec: spec({ field: 'config.vm.usable_count', gt: 0 }), files, widget_id: 'w1',
  config: JSON.stringify(config), ...over,
});
const server = { platform: 'linux', hostname: 'host' };

describe('a collector `when`', () => {
  it('runs per widget instance and carries the condition and the settings', () => {
    const [c] = collectorsFrom([row({ vm: { usable_count: 2, usable_csv: 'libvirt' } })]);
    expect(c.key).toBe('vm#w1');
    expect(c.instanceId).toBe('w1');
    expect(c.when).toEqual({ field: 'config.vm.usable_count', gt: 0 });
    expect(c.config).toEqual({ vm: { usable_count: 2, usable_csv: 'libvirt' } });
  });

  it('does not apply when the condition is false for that widget instance', () => {
    const [idle] = collectorsFrom([row({ vm: { usable_count: 0 } })]);
    const [ready] = collectorsFrom([row({ vm: { usable_count: 1 } })]);
    expect(applies(idle, server)).toBe(false);
    expect(applies(ready, server)).toBe(true);
  });

  it('marks a skipped collector as "not collected" instead of a result', () => {
    expect(notCollected()).toEqual({ ok: true, data: null, notCollected: true });
  });

  it('keeps each instance in its own section', () => {
    expect(sectionFor('vm', 'w1')).toBe('pkg:vm#w1');
  });

  it('applies the same condition to a state probe', () => {
    const [probe] = stateProbesFrom([row({ vm: { usable_count: 0 } })]);
    expect(probe.when).toEqual({ field: 'config.vm.usable_count', gt: 0 });
    expect(probeApplies(probe, server)).toBe(false);
    const [ready] = stateProbesFrom([row({ vm: { usable_count: 1 } })]);
    expect(probeApplies(ready, server)).toBe(true);
  });
});

describe('settings paths in script arguments', () => {
  it('reads a dotted settings key', () => {
    expect(configValue({ vm: { usable_csv: 'libvirt,incus' } }, 'config.vm.usable_csv')).toBe('libvirt,incus');
    expect(configValue({ usable_csv: 'top' }, 'config.usable_csv')).toBe('top');
    expect(configValue({ vm: {} }, 'config.vm.missing')).toBeUndefined();
  });

  it('passes the nested value to the script parameter', () => {
    expect(resolveArgs({ backends: 'config.vm.usable_csv' }, {}, { vm: { usable_csv: 'libvirt' } })).toEqual({ backends: 'libvirt' });
  });
});
