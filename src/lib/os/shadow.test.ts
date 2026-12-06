import { describe, expect, it } from 'vitest';
import { compareSnapshots, firstShadowProbes, ShadowLogLimiter, TOLERANCES } from './shadow';

const snap = (over: Record<string, unknown> = {}) => ({
  sections: {
    cpu_memory: {
      cpu: { usagePercent: 10, cores: [{ usagePercent: 10 }], temperature: 50 },
      memory: { usagePercent: 40, usedMB: 1000 },
      uptimeSeconds: 100,
    },
    net_rates: { rates: { eth0: { rxBps: 10, txBps: 20 } }, rxBps: 10, txBps: 20 },
    disk_io: { readBps: 5, writeBps: 6, devices: [{ name: 'sda', readBps: 5, writeBps: 6 }] },
    network: [{ name: 'eth0', rxBps: 10, txBps: 20, state: 'UP' }],
    disks: [{ mountPoint: '/', usagePercent: 50, readBps: 5, writeBps: 6 }],
    metrics: { 'cpu.usage': 10 },
  },
  metrics: { 'cpu.usage': 10, 'net.rx_bps': 10, 'disk.root_used_pct': 50 },
  ...over,
});

describe('shadow snapshot comparison', () => {
  it('finds no difference in identical snapshots', () => {
    expect(compareSnapshots(snap(), snap())).toEqual([]);
  });

  it('ignores values that legitimately move between two samples', () => {
    const b = snap();
    b.sections.cpu_memory.cpu.usagePercent = 20;
    b.sections.cpu_memory.cpu.cores[0].usagePercent = 21;
    b.sections.cpu_memory.cpu.temperature = 52;
    b.sections.cpu_memory.memory.usedMB = 1040;
    b.sections.cpu_memory.uptimeSeconds = 130;
    b.sections.net_rates.rates.eth0.rxBps = 900;
    b.sections.net_rates.rxBps = 900;
    b.sections.disk_io.readBps = 900;
    b.sections.disk_io.devices[0].readBps = 900;
    b.sections.network[0].rxBps = 900;
    b.sections.disks[0].readBps = 900;
    b.metrics['net.rx_bps'] = 900;
    expect(compareSnapshots(snap(), b)).toEqual([]);
  });

  it('reports a difference outside the tolerance table', () => {
    const b = snap();
    b.metrics['cpu.usage'] = 40; // tolerance is 15
    expect(compareSnapshots(snap(), b)).toEqual(['metrics.cpu.usage: 10 vs 40']);
  });

  it('reports a non-volatile field missing on one side', () => {
    const b = snap();
    delete (b.sections as Record<string, unknown>).disks;
    expect(compareSnapshots(snap(), b).some(d => d.startsWith('sections.disks'))).toBe(true);
  });

  it('does not report a volatile field missing on the first poll of one path', () => {
    const b = snap();
    delete (b.metrics as Record<string, unknown>)['net.rx_bps'];
    expect(compareSnapshots(snap(), b)).toEqual([]);
  });

  it('has a tolerance table with at least one entry', () => {
    expect(TOLERANCES.length).toBeGreaterThan(0);
  });
});

describe('shadow log rate limit', () => {
  it('allows at most five lines per host per ten minutes', () => {
    const now = 0;
    const limiter = new ShadowLogLimiter({ now: () => now });
    expect(limiter.take('host', 3, now)).toBe(3);
    expect(limiter.take('host', 3, now)).toBe(2);
    expect(limiter.take('host', 3, now)).toBe(0);
    expect(limiter.take('other', 2, now)).toBe(2);
  });

  it('starts a new window after ten minutes', () => {
    let now = 0;
    const limiter = new ShadowLogLimiter({ now: () => now });
    expect(limiter.take('host', 5, now)).toBe(5);
    expect(limiter.take('host', 1, now)).toBe(0);
    now = 10 * 60 * 1000;
    expect(limiter.take('host', 5, now)).toBe(5);
  });
});

describe('first shadow poll probes', () => {
  it('includes the slow tier but not tiers held back by an initial delay', () => {
    const tiers = [
      { name: 'fast', probes: ['stat', 'mem'], periodMs: 0 },
      { name: 'slow', probes: ['services', 'system'], periodMs: 300000 },
      { name: 'late', probes: ['inventory'], periodMs: 600000, initialDelayMs: 120000 },
    ];
    expect(firstShadowProbes(tiers)).toEqual(['stat', 'mem', 'services', 'system']);
  });

  it('covers the system probe for both built-in packages', async () => {
    const { getAdapter } = await import('./registry');
    for (const id of ['linux', 'windows']) {
      expect(firstShadowProbes(getAdapter(id).collector.tiers)).toContain('system');
    }
  });
});

describe('shadow tolerances found on real hosts', () => {
  it('accepts load averages, disk rates and a few degrees of temperature drift', () => {
    const a = { sections: { cpu_memory: { cpu: { loadAvg1: 0.46, loadAvg5: 0.62, temperature: 43 } } }, metrics: { disk: { read_bps: 45845 }, cpu: { temp: 43 } } };
    const b = { sections: { cpu_memory: { cpu: { loadAvg1: 0.5, loadAvg5: 0.63, temperature: 49 } } }, metrics: { disk: { read_bps: 22141 }, cpu: { temp: 49 } } };
    expect(compareSnapshots(a as never, b as never)).toEqual([]);
  });

  it('accepts the 10-20 degree spikes of the package sensor, but not a different sensor or a unit error', () => {
    const cpu = (temperature: number, temperatureSource = 'x86_pkg_temp') => ({ sections: { cpu_memory: { cpu: { temperature, temperatureSource } } }, metrics: { cpu: { temp: temperature } } });
    expect(compareSnapshots(cpu(42) as never, cpu(54) as never)).toEqual([]);
    expect(compareSnapshots(cpu(62) as never, cpu(45) as never)).toEqual([]);
    expect(compareSnapshots(cpu(43) as never, cpu(43, 'pch_skylake') as never).length).toBe(1);
    expect(compareSnapshots(cpu(43) as never, cpu(43000) as never).length).toBe(2);
  });

  it('accepts the memory movement seen between two reads, but not a unit or field mistake', () => {
    const mem = (usedMB: number, freeMB: number) => ({ sections: { cpu_memory: { memory: { usedMB, freeMB, availableMB: 32000 - usedMB } } }, metrics: { mem: { used_mb: usedMB } } });
    expect(compareSnapshots(mem(5618, 290) as never, mem(5509, 415) as never)).toEqual([]);
    expect(compareSnapshots(mem(2049, 6142) as never, mem(1967, 6224) as never)).toEqual([]);
    expect(compareSnapshots(mem(5618, 290) as never, mem(5618000, 290) as never).length).toBeGreaterThan(0);
    expect(compareSnapshots(mem(5618, 290) as never, mem(5618, 24000) as never).length).toBe(1);
  });

  it('still reports a missing CPU model', () => {
    const a = { sections: { cpu_memory: { cpu: { model: 'Intel(R) Core(TM) i7' } } } };
    const b = { sections: { cpu_memory: { cpu: { model: 'Unknown' } } } };
    expect(compareSnapshots(a as never, b as never).length).toBe(1);
  });
});

describe('first shadow poll with extra tiers', () => {
  const legacy = { sections: { cpu_memory: { cpu: { model: 'X' } } } };
  const pkg = { sections: { cpu_memory: { cpu: { model: 'X' } }, disks: [{ mountPoint: 'C:', sizeMB: 65208 }] } };

  it('reports a field only the package path has by default', () => {
    expect(compareSnapshots(legacy as never, pkg as never)).toEqual(['sections.disks[0].mountPoint: missing vs "C:"', 'sections.disks[0].sizeMB: missing vs 65208']);
  });

  it('skips paths the legacy poll did not collect when asked, but still compares the shared ones', () => {
    expect(compareSnapshots(legacy as never, pkg as never, { skipMissingInLegacy: true })).toEqual([]);
    const wrong = { sections: { cpu_memory: { cpu: { model: 'Unknown' } } } };
    expect(compareSnapshots(legacy as never, wrong as never, { skipMissingInLegacy: true }).length).toBe(1);
  });

  it('accepts disk usage drifting by a megabyte or two between the two reads', () => {
    const a = { sections: { disks: [{ usedMB: 214005, availableMB: 696465 }] } };
    const b = { sections: { disks: [{ usedMB: 214006, availableMB: 696464 }] } };
    expect(compareSnapshots(a as never, b as never)).toEqual([]);
  });
});
