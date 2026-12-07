import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const linux = require('../collect/linux');
const windows = require('../collect/windows');
const { getNormalizer, NORMALIZER_NAMES, UnknownNormalizerError } = require('./normalizers');

const MEMINFO = `MemTotal:       16384000 kB
MemFree:         2048000 kB
MemAvailable:    8192000 kB
Buffers:          100000 kB
Cached:          4000000 kB
SwapTotal:       2097152 kB
SwapFree:        1048576 kB`;

const LINUX_OUTPUT = [
  '@@BOSUN stat', 'cpu 100 0 100 800 0 0 0 0', 'cpu0 100 0 100 800 0 0 0 0',
  '@@BOSUN mem', MEMINFO,
  '@@BOSUN load', '0.50 0.40 0.30 1/100 1234', '3600.5 7000.0',
  '@@BOSUN temp', 'x86_pkg_temp 55000',
  '@@BOSUN netdev', 'Inter-|   Receive |  Transmit', ' face |bytes packets', '  eth0: 1000 10 0 0 0 0 0 0 2000 10 0 0 0 0 0 0',
  '@@BOSUN diskstats', '   8 0 sda 10 0 1000 0 20 0 2000 0 0 0 0 0 0',
  '@@BOSUN df', '/dev/sda2 ext4 102400000 51200000 51200000 50% /',
  '@@BOSUN ip', 'SSHCONN 10.0.0.5 2222 192.168.1.130 22', 'PHYS eth0', 'WIFI', 'DEFAULT eth0',
  JSON.stringify([{ ifname: 'eth0', operstate: 'UP', mtu: 1500, address: 'aa:bb:cc:dd:ee:ff', addr_info: [{ family: 'inet', local: '192.168.1.130' }] }]),
  '@@BOSUN services', 'ssh.service loaded active running OpenSSH server',
  '@@BOSUN system', 'NAME="Ubuntu"', 'ID=ubuntu', 'VERSION_ID="22.04"', 'VERSION_CODENAME=jammy', 'PRETTY_NAME="Ubuntu 22.04"',
  '@@KERNEL 5.15.0', '@@ARCH x86_64', '@@HOST h', '@@CPUS 1', '@@MODEL Test CPU', '@@CORES 1',
  '@@BOSUN end', '',
].join('\n');

const WINDOWS_RAW = {
  stat: JSON.stringify({ busy100ns: 1_000_000, ts100ns: 10_000_000, threads: 2, uptimeSeconds: 100, cores: [] }),
  mem: JSON.stringify({ totalKB: 16_384_000, freeKB: 8_192_000, pageTotalKB: 2_097_152, pageFreeKB: 1_048_576 }),
  system: JSON.stringify({ caption: 'Windows', version: '10.0', build: '19045', arch: '64-bit', host: 'h', model: 'CPU', cores: 2, threads: 4 }),
};

/** A canonical script: each section is one JSON document under the same markers. */
function canonicalText(overrides: Record<string, unknown> = {}, skip: string[] = []): string {
  const sections: Record<string, unknown> = {
    stat: { unit: 'ticks', idle: 800, total: 1000, threads: 2, uptimeSeconds: 3600, cores: [{ id: '0', idle: 400, total: 500 }, { id: '1', idle: 400, total: 500 }] },
    mem: { totalMB: 16000, availableMB: 8000, usedMB: 8000, swapTotalMB: 2048, swapUsedMB: 1024, cachedMB: 4000 },
    netdev: { unit: 'bytes', interfaces: [{ name: 'eth0', rx: 1000, tx: 2000 }, { name: 'lo', rx: 10, tx: 10, virtual: true }] },
    diskstats: { unit: 'bytes', devices: [{ name: 'sda', read: 1000, write: 2000 }] },
    df: [{ filesystem: '/dev/sda2', fsType: 'ext4', sizeMB: 102400, usedMB: 51200, availableMB: 51200, usagePercent: 50, mountPoint: '/' }],
    ip: { serverIp: '10.0.0.5', defaultInterface: 'eth0', interfaces: [{ name: 'eth0', state: 'UP', mtu: 1500, macAddress: 'aa:bb:cc:dd:ee:ff', ipv4: ['192.168.1.10'], ipv6: [], physical: true, wireless: false, default: true }] },
    gpu: [{ index: 0, name: 'GPU', vram_total_mb: 12288, vram_used_mb: 1024, utilization_percent: 37, temperature_c: 51, power_watts: 25.3, power_limit_watts: 170, fan_percent: 30 }],
    services: [{ name: 'ssh', status: 'running', description: 'OpenSSH', enabled: true }],
    system: { name: 'Linux', id: 'ubuntu', version: '22.04', codename: 'jammy', prettyName: 'Ubuntu 22.04', kernel: '5.15', architecture: 'x86_64', hostname: 'h', cpuModel: 'CPU', cpuThreads: 2, cpuCores: 2 },
    temp: { celsius: 55, source: 'x86_pkg_temp' },
    ...overrides,
  };
  const lines: string[] = [];
  for (const [name, body] of Object.entries(sections)) {
    if (skip.includes(name)) continue;
    lines.push(`@@BOSUN ${name}`, typeof body === 'string' ? body : JSON.stringify(body));
  }
  lines.push('@@BOSUN end', '');
  return lines.join('\n');
}

describe('normalizer registry', () => {
  it('knows the three names', () => {
    expect([...NORMALIZER_NAMES].sort()).toEqual(['canonical', 'linux-proc', 'windows-cim']);
    expect(getNormalizer('canonical').name).toBe('canonical');
  });

  it('rejects an unknown name', () => {
    expect(() => getNormalizer('nope')).toThrow(UnknownNormalizerError);
  });

  it('delegates linux-proc to the existing Linux parsers unchanged', () => {
    const normalizer = getNormalizer('linux-proc');
    expect(normalizer.splitSections).toBe(linux.splitSections);
    expect(normalizer.buildSnapshot).toBe(linux.buildSnapshot);
    const raw = normalizer.splitSections(LINUX_OUTPUT);
    expect(normalizer.buildSnapshot(raw, null, 1_000_000)).toEqual(linux.buildSnapshot(linux.splitSections(LINUX_OUTPUT), null, 1_000_000));
  });

  it('delegates windows-cim to the existing Windows parsers unchanged', () => {
    const normalizer = getNormalizer('windows-cim');
    expect(normalizer.splitSections).toBe(windows.splitSections);
    expect(normalizer.buildSnapshot).toBe(windows.buildSnapshot);
    expect(normalizer.buildSnapshot(WINDOWS_RAW, null, 0)).toEqual(windows.buildSnapshot(WINDOWS_RAW, null, 0));
  });
});

describe('canonical normalizer', () => {
  it('builds the stored snapshot shape from canonical JSON sections', () => {
    const normalizer = getNormalizer('canonical');
    const snap = normalizer.buildSnapshot(normalizer.splitSections(canonicalText()), null, 1_000_000);
    expect(snap.notes).toEqual([]);
    expect(snap.sections.cpu_memory.cpu.usagePercent).toBeNull();
    expect(snap.sections.cpu_memory.cpu.cores[0].usagePercent).toBeNull();
    expect(snap.sections.cpu_memory.cpu.temperature).toBe(55);
    expect(snap.sections.cpu_memory.memory).toMatchObject({ totalMB: 16000, usedMB: 8000, swapUsedMB: 1024 });
    expect(snap.metrics['cpu.usage']).toBeUndefined();
    expect(snap.metrics['net.rx_bps']).toBeUndefined();
    expect(snap.sections.network_headline).toEqual({ name: 'eth0', ipv4: '192.168.1.10', state: 'UP', macAddress: 'aa:bb:cc:dd:ee:ff' });
    expect(snap.sections.disks[0]).toMatchObject({ mountPoint: '/', usagePercent: 50 });
    expect(snap.sections.gpus[0]).toMatchObject({ index: 0, utilization_percent: 37 });
    expect(snap.metrics['gpu0.util']).toBe(37);
    expect(snap.sections.services[0]).toMatchObject({ name: 'ssh', status: 'running' });
    expect(snap.sections.system).toMatchObject({ id: 'ubuntu', cpuThreads: 2 });
  });

  it('diffs cumulative counters between polls and derives rates', () => {
    const normalizer = getNormalizer('canonical');
    const first = normalizer.buildSnapshot(normalizer.splitSections(canonicalText()), null, 1_000_000);
    const second = normalizer.buildSnapshot(normalizer.splitSections(canonicalText({
      stat: { unit: 'ticks', idle: 850, total: 1200, threads: 2, uptimeSeconds: 3610, cores: [{ id: '0', idle: 425, total: 600 }, { id: '1', idle: 425, total: 600 }] },
      netdev: { unit: 'bytes', interfaces: [{ name: 'eth0', rx: 3000, tx: 4000 }, { name: 'lo', rx: 10, tx: 10, virtual: true }] },
      diskstats: { unit: 'bytes', devices: [{ name: 'sda', read: 3000, write: 4000 }] },
    })), first.state, 1_010_000);
    expect(second.sections.cpu_memory.cpu.usagePercent).toBe(75); // 150 busy of 200 total
    expect(second.sections.cpu_memory.cpu.cores[0].usagePercent).toBe(75);
    expect(second.metrics['cpu.usage']).toBe(75);
    expect(second.metrics['net.rx_bps']).toBe(200); // 2000 bytes over 10 s, loopback excluded
    expect(second.metrics['net.tx_bps']).toBe(200);
    expect(second.metrics['disk.read_bps']).toBe(200);
    expect(second.metrics['disk.write_bps']).toBe(200);
    expect(second.sections.disks[0]).toMatchObject({ readBps: 200, writeBps: 200 });
  });

  it('treats a lower counter as a reset instead of a negative rate', () => {
    const normalizer = getNormalizer('canonical');
    const first = normalizer.buildSnapshot(normalizer.splitSections(canonicalText()), null, 1_000_000);
    const second = normalizer.buildSnapshot(normalizer.splitSections(canonicalText({
      netdev: { unit: 'bytes', interfaces: [{ name: 'eth0', rx: 100, tx: 100 }] },
      diskstats: { unit: 'bytes', devices: [{ name: 'sda', read: 100, write: 100 }] },
    })), first.state, 1_010_000);
    expect(second.metrics['net.rx_bps']).toBe(0);
    expect(second.metrics['net.tx_bps']).toBe(0);
    expect(second.metrics['disk.read_bps']).toBe(0);
    expect(second.metrics['disk.write_bps']).toBe(0);
  });

  it('drops a malformed section with a note and keeps the rest', () => {
    const normalizer = getNormalizer('canonical');
    const text = ['@@BOSUN stat', '{not json', '@@BOSUN mem', '{"totalMB":100,"availableMB":40}', '@@BOSUN end', ''].join('\n');
    const snap = normalizer.buildSnapshot(normalizer.splitSections(text), null, 0);
    expect(snap.notes).toContain('stat: body is not valid JSON');
    expect(snap.sections.cpu_memory.memory).toMatchObject({ totalMB: 100, usedMB: 60 });
  });

  it('drops a section with an unknown counter unit instead of guessing', () => {
    const normalizer = getNormalizer('canonical');
    const snap = normalizer.buildSnapshot(normalizer.splitSections(canonicalText({
      netdev: { unit: 'furlongs', interfaces: [{ name: 'eth0', rx: 1, tx: 1 }] },
    })), null, 0);
    expect(snap.notes).toContain('netdev: unknown counter unit "furlongs"');
    expect(snap.sections.net_rates).toBeUndefined();
  });

  it('drops an oversized section with a note', () => {
    const normalizer = getNormalizer('canonical');
    const huge = `{"totalMB":100,"padding":"${'x'.repeat(2 * 1024 * 1024)}"}`;
    const text = ['@@BOSUN mem', huge, '@@BOSUN end', ''].join('\n');
    const snap = normalizer.buildSnapshot(normalizer.splitSections(text), null, 0);
    expect(snap.notes.some((n: string) => n.startsWith('mem: section is larger'))).toBe(true);
    expect(snap.sections.cpu_memory.memory).toBeNull();
  });

  it('reads the load average from its own section and records the 1-minute load as a metric', () => {
    const normalizer = getNormalizer('canonical');
    const snap = normalizer.buildSnapshot(normalizer.splitSections(canonicalText({ load: { load1: 0.5, load5: 0.4567, load15: 0.3 } })), null, 0);
    expect(snap.notes).toEqual([]);
    expect(snap.sections.cpu_memory.cpu).toMatchObject({ loadAvg1: 0.5, loadAvg5: 0.46, loadAvg15: 0.3 });
    expect(snap.metrics['cpu.load1']).toBe(0.5);
  });

  it('shows no load until the section arrives, and keeps the last load on a poll that does not carry it', () => {
    const normalizer = getNormalizer('canonical');
    const none = normalizer.buildSnapshot(normalizer.splitSections(canonicalText()), null, 0);
    expect(none.sections.cpu_memory.cpu).toMatchObject({ loadAvg1: 0, loadAvg5: 0, loadAvg15: 0 });
    expect(none.metrics['cpu.load1']).toBeUndefined();

    const first = normalizer.buildSnapshot(normalizer.splitSections(canonicalText({ load: { load1: 1.25, load5: 0.75, load15: 0.5 } })), null, 0);
    const second = normalizer.buildSnapshot(normalizer.splitSections(canonicalText()), first.state, 1000);
    expect(second.sections.cpu_memory.cpu).toMatchObject({ loadAvg1: 1.25, loadAvg5: 0.75, loadAvg15: 0.5 });
    expect(second.metrics['cpu.load1']).toBe(1.25);
  });

  it('drops a load section with a negative, missing or non-numeric value, and keeps the previous load', () => {
    const normalizer = getNormalizer('canonical');
    const first = normalizer.buildSnapshot(normalizer.splitSections(canonicalText({ load: { load1: 2, load5: 1, load15: 0.5 } })), null, 0);
    for (const bad of [{ load1: -1, load5: 1, load15: 1 }, { load1: 1, load5: 1 }, { load1: 'x', load5: 1, load15: 1 }, '[1,2,3]']) {
      const snap = normalizer.buildSnapshot(normalizer.splitSections(canonicalText({ load: bad })), first.state, 1000);
      expect(snap.notes.some((n: string) => n.startsWith('load: '))).toBe(true);
      expect(snap.sections.cpu_memory.cpu).toMatchObject({ loadAvg1: 2, loadAvg5: 1, loadAvg15: 0.5 });
    }
  });

  it('keeps the rows nested under a disk row (the datasets of a ZFS pool), one level, and drops unusable ones', () => {
    const normalizer = getNormalizer('canonical');
    const row = (filesystem: string, mountPoint: string, extra: Record<string, unknown> = {}) => ({ filesystem, fsType: 'zfs', sizeMB: 1000, usedMB: 100, availableMB: 900, usagePercent: 10, mountPoint, ...extra });
    const df = [
      row('/dev/ada0p1', '/boot', { fsType: 'msdosfs' }),
      row('zroot', '/zroot', { children: [row('zroot/ROOT', '/'), { filesystem: 'zroot/none', sizeMB: 0 }, 'junk', row('zroot/home', '/home', { children: [row('deeper', '/x')] })] }),
      row('tank', '/tank', { children: [] }),
    ];
    const snap = normalizer.buildSnapshot(normalizer.splitSections(canonicalText({ df })), null, 1_000_000);
    const disks = snap.sections.disks;
    // the pool that holds / comes first; a row with no (usable) children has no children key
    expect(disks.map((d: { filesystem: string }) => d.filesystem)).toEqual(['zroot', '/dev/ada0p1', 'tank']);
    expect(disks[0].children.map((c: { filesystem: string }) => c.filesystem)).toEqual(['zroot/ROOT', 'zroot/home']);
    expect(disks[0].children[1].children).toBeUndefined();
    expect(disks[1].children).toBeUndefined();
    expect(disks[2].children).toBeUndefined();
    expect(snap.metrics['disk.root_used_pct']).toBe(10);
  });
});
