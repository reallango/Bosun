import { describe, it, expect } from 'vitest';
import { getAdapter } from './registry';

/**
 * Which reading is the CPU temperature. The raw text is what the Linux `temp` probe printed on a real host
 * (AI-NUC, i5-7260U, 2026-12-06): thermal zones first, then the CPU hwmon chips.
 */
const RAW = [
  'pch_skylake 44000',
  'iwlwifi_1 ',
  'x86_pkg_temp 52000',
  'coretemp 45000',
].join('\n');

// The CPU/memory section is only built when the stat and mem probes ran, so give it minimal ones.
const STAT = 'cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 100 0 100 800 0 0 0 0 0 0\n';
const MEM = 'MemTotal: 2048000 kB\nMemFree: 1024000 kB\nMemAvailable: 1500000 kB\nBuffers: 0 kB\nCached: 0 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n';
const text = (raw: string) => `@@BOSUN stat\n${STAT}\n@@BOSUN mem\n${MEM}\n@@BOSUN temp\n${raw}\n`;

/** The snapshot's shape is the store's (untyped in the adapter); the test reads only what it asserts on. */
type Snap = { sections: { cpu_memory: { cpu: { temperature: number | null; temperatureSource: string | null } } }; metrics: Record<string, number> };

const snapshotFor = (_platformId: 'linux', raw: string): Snap => {
  const adapter = getAdapter('linux');
  return adapter.collector.buildSnapshot(adapter.collector.splitSections(text(raw)), undefined, 1_000_000) as Snap;
};

describe('the Linux collector reports the CPU package sensor', () => {
  it('picks x86_pkg_temp over the chipset (pch_skylake), the Wi-Fi card and the empty zone', () => {
    const snap = snapshotFor('linux', RAW);
    expect(snap.sections.cpu_memory.cpu.temperature).toBe(52);
    expect(snap.sections.cpu_memory.cpu.temperatureSource).toBe('x86_pkg_temp');
    expect(snap.metrics['cpu.temp']).toBe(52);
  });

  it('the legacy path and the package path choose the same sensor from the same text', () => {
    const adapter = getAdapter('linux');
    const pkg = adapter.collector.buildSnapshot(adapter.collector.splitSections(text(RAW)), undefined, 1_000_000) as Snap;
    const legacy = adapter.collector.legacy!.buildSnapshot(adapter.collector.legacy!.splitSections(text(RAW)), undefined, 1_000_000) as Snap;
    expect(pkg.sections.cpu_memory.cpu.temperatureSource).toBe(legacy.sections.cpu_memory.cpu.temperatureSource);
    expect(pkg.metrics['cpu.temp']).toBe(legacy.metrics['cpu.temp']);
  });

  it('falls back to the coretemp hwmon chip when no thermal zone is the package sensor', () => {
    const snap = snapshotFor('linux', 'pch_skylake 44000\ncoretemp 45000');
    expect(snap.sections.cpu_memory.cpu.temperatureSource).toBe('coretemp');
    expect(snap.sections.cpu_memory.cpu.temperature).toBe(45);
  });

  it('reports no temperature when the only readings are empty or zero', () => {
    const snap = snapshotFor('linux', 'iwlwifi_1 \nbogus 0');
    expect(snap.sections.cpu_memory.cpu.temperature).toBeNull();
  });
});
