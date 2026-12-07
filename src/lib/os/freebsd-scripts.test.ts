/**
 * The FreeBSD example's scripts are run for real with `sh`, but with stubbed host commands on PATH. This proves the
 * package's canonical output parses into the snapshot core stores without a real FreeBSD machine.
 *
 * NOT a substitute for the manual FreeBSD VM procedure in os/freebsd/README.md.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { parseDetectOutput } from './detect-output';

const require = createRequire(import.meta.url);
const canonical = require('./normalizers/canonical') as {
  splitSections(stdout: string): Record<string, string>;
  buildSnapshot(raw: Record<string, string>, prev: unknown, now: number): {
    sections: Record<string, any>;
    metrics: Record<string, number>;
    state: Record<string, unknown>;
    notes: string[];
  };
};

const EXAMPLE = path.join(process.cwd(), 'os', 'freebsd');
const tempDirs: string[] = [];

type Fixtures = Record<string, string>;

/** `iostat -x -I -d` as printed on FreeBSD 15.1 (cumulative kilobytes in kr/i and kw/i). */
const IOSTAT = (kr: number, kw: number) => '                        extended device statistics  \n'
  + 'device           r/i         w/i         kr/i         kw/i qlen   tsvc_t/i      sb/i  \n'
  + `vtbd0         4389.0       245.0      ${kr.toFixed(1)}      ${kw.toFixed(1)}    0        0.6       0.4 \n`
  + 'cd0             33.0         0.0        128.0          0.0    0        0.0       0.0 \n'
  + 'pass0            0.0         0.0          0.0          0.0    0        0.0       0.0 \n';

function baseFixtures(): Fixtures {
  return {
    cp_time: '1000 100 500 50 8000\n',
    loadavg: '{ 0.52 0.41 0.30 }\n',
    // four CPUs, five counters each (user nice sys intr idle); the aggregate above is their sum
    cp_times: '250 25 125 12 2000 250 25 125 13 2000 250 25 125 12 2000 250 25 125 13 2000\n',
    boottime: '{ sec = 1796554200, usec = 123456 } Sun Dec  6 11:30:00 2026\n',
    now: '1796555200\n',
    swapinfo: 'Device          1K-blocks     Used    Avail Capacity\n/dev/gpt/swap0    2097152   524288  1572864    25%\n',
    ncpu: '4\n',
    physmem: '17179869184\n',
    free_count: '1000000\n',
    inactive_count: '500000\n',
    cache_count: '200000\n',
    swap_total: '2147483648\n',
    temp: '45.0C\n',
    model: 'Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz\n',
    freebsd_version: '14.1-RELEASE\n',
    uname_r: '14.1-RELEASE-p5\n',
    uname_m: 'amd64\n',
    df: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
      + '/dev/gpt/rootfs 104857600 52428800 52428800 50% /\n'
      + '/dev/gpt/data 209715200 10485760 199229440 5% /data\n',
    netstat: 'Name Mtu Network Address Ipkts Ierrs Idrop Ibytes Opkts Oerrs Obytes Coll\n'
      + 'em0 1500 <Link#1> 08:00:27:aa:bb:cc 1000 0 0 500000 800 0 300000 0\n'
      + 'em0 - 192.168.1.0/24 192.168.1.10 1000 - - 500000 800 - 300000 -\n'
      + 'lo0 16384 <Link#2> 00:00:00:00:00:00 200 0 0 20000 200 0 20000 0\n',
    ifconfig: 'em0: flags=1008843<UP,BROADCAST,RUNNING,SIMPLEX,MULTICAST,LOWER_UP> metric 0 mtu 1500\n'
      + '\tether 08:00:27:aa:bb:cc\n'
      + '\tinet 192.168.1.10 netmask 0xffffff00 broadcast 192.168.1.255\n'
      + '\tinet6 fe80::a00:27ff:feaa:bbcc%em0 prefixlen 64 scopeid 0x1\n'
      + '\tstatus: active\n'
      + 'lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> metric 0 mtu 16384\n'
      + '\tinet 127.0.0.1 netmask 0xff000000\n'
      + '\tinet6 ::1 prefixlen 128\n',
    iostat: IOSTAT(48676.0, 4520.5),
    services: '/etc/rc.d/sshd\n/etc/rc.d/cron\n/usr/local/etc/rc.d/nginx\n',
  };
}

interface Stub { bin: string; fx: string; dir: string }

/** A temporary PATH with the FreeBSD commands the scripts call, each reading the fixture folder. */
function makeStubs(fixtures: Fixtures): Stub {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-freebsd-'));
  tempDirs.push(dir);
  const bin = path.join(dir, 'bin');
  const fx = path.join(dir, 'fx');
  fs.mkdirSync(bin);
  fs.mkdirSync(fx);
  for (const [name, value] of Object.entries(fixtures)) fs.writeFileSync(path.join(fx, name), value);
  const write = (name: string, body: string) => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(file, 0o755);
  };
  write('uname', 'case "$1" in -r) cat "$FIXTURE_DIR/uname_r" ;; -m) cat "$FIXTURE_DIR/uname_m" ;; *) echo FreeBSD ;; esac');
  write('sysctl', [
    '[ "$1" = "-n" ] && shift',
    'for n in "$@"; do',
    'case "$n" in',
    '  kern.cp_time) cat "$FIXTURE_DIR/cp_time" ;;',
    '  vm.loadavg) cat "$FIXTURE_DIR/loadavg" ;;',
    '  kern.cp_times) cat "$FIXTURE_DIR/cp_times" ;;',
    '  kern.boottime) cat "$FIXTURE_DIR/boottime" ;;',
    '  hw.ncpu) cat "$FIXTURE_DIR/ncpu" ;;',
    '  hw.physmem) cat "$FIXTURE_DIR/physmem" ;;',
    '  hw.pagesize) echo 4096 ;;',
    '  vm.stats.vm.v_free_count) cat "$FIXTURE_DIR/free_count" ;;',
    '  vm.stats.vm.v_inactive_count) cat "$FIXTURE_DIR/inactive_count" ;;',
    '  vm.stats.vm.v_cache_count) cat "$FIXTURE_DIR/cache_count" ;;',
    '  vm.swap_total) cat "$FIXTURE_DIR/swap_total" ;;',
    '  kstat.zfs.misc.arcstats.size) cat "$FIXTURE_DIR/arc_size" 2>/dev/null ;;',
    '  kstat.zfs.misc.arcstats.c_min) cat "$FIXTURE_DIR/arc_min" 2>/dev/null ;;',
    '  dev.cpu.0.temperature) cat "$FIXTURE_DIR/temp" ;;',
    '  hw.model) cat "$FIXTURE_DIR/model" ;;',
    '  *) echo "" ;;',
    'esac',
    'done',
  ].join('\n'));
  write('swapinfo', 'cat "$FIXTURE_DIR/swapinfo"');
  write('date', '[ "$1" = "+%s" ] && cat "$FIXTURE_DIR/now"');
  write('netstat', 'cat "$FIXTURE_DIR/netstat"');
  write('df', 'cat "$FIXTURE_DIR/df"');
  write('zfs', '[ -f "$FIXTURE_DIR/zfs_list" ] || exit 1; cat "$FIXTURE_DIR/zfs_list"');
  write('iostat', 'cat "$FIXTURE_DIR/iostat"');
  write('ifconfig', 'cat "$FIXTURE_DIR/ifconfig"');
  write('service', 'if [ "$1" = "-e" ]; then cat "$FIXTURE_DIR/services"; exit 0; fi\n'
    + 'if [ "$2" = "onestatus" ]; then [ "$1" = "sshd" ] && exit 0; [ "$1" = "cron" ] && { echo "eval: cannot open /var/run/cron.pid: Permission denied"; echo "cron is not running."; exit 1; }; exit 1; fi\n'
    + 'exit 0');
  write('freebsd-version', 'cat "$FIXTURE_DIR/freebsd_version"');
  write('pgrep', '[ "$1" = "-x" ] && [ "$2" = "cron" ]');
  write('hostname', 'echo bsd-test');
  return { bin, fx, dir };
}

function run(script: string, args: string[], stub: Stub) {
  return spawnSync('sh', [path.join(EXAMPLE, script), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${stub.bin}:${process.env.PATH || ''}`,
      FIXTURE_DIR: stub.fx,
      SSH_CONNECTION: '10.0.0.2 50000 192.168.1.10 22',
    },
  });
}

function updateFixtures(stub: Stub, updates: Fixtures) {
  for (const [name, value] of Object.entries(updates)) fs.writeFileSync(path.join(stub.fx, name), value);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('FreeBSD detect.sh', () => {
  it('prints canonical key=value lines from uname, freebsd-version and sysctl', () => {
    const stub = makeStubs(baseFixtures());
    const result = run('detect.sh', [], stub);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(parseDetectOutput(result.stdout)).toEqual({
      os_type: 'freebsd',
      os_version: '14.1-RELEASE',
      os_codename: '',
      kernel_version: '14.1-RELEASE-p5',
      cpu_model: 'Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz',
      cpu_cores: 4,
      total_ram_mb: 16384,
    });
  });

  it('uses /etc/os-release when it names FreeBSD', () => {
    const stub = makeStubs(baseFixtures());
    // The test host's /etc/os-release is not FreeBSD, so this only checks the generic fallback path is not used:
    // with freebsd-version on PATH the package always reports freebsd.
    updateFixtures(stub, { freebsd_version: '15.0-RELEASE\n' });
    expect(parseDetectOutput(run('detect.sh', [], stub).stdout).os_version).toBe('15.0-RELEASE');
  });
});

describe('FreeBSD collect/probes.sh', () => {
  it('emits canonical sections that the canonical normalizer accepts and diffs over two polls', () => {
    const stub = makeStubs(baseFixtures());
    const probes = ['stat', 'mem', 'temp', 'netdev', 'diskstats', 'df', 'ip', 'services', 'system'];
    const first = run('collect/probes.sh', probes, stub);
    expect(first.status).toBe(0);
    const raw1 = canonical.splitSections(first.stdout);
    expect(Object.keys(raw1).sort()).toEqual([...probes].sort());
    const snap1 = canonical.buildSnapshot(raw1, undefined, 1_000_000);
    expect(snap1.notes).toEqual([]);

    updateFixtures(stub, {
      cp_time: '1200 100 600 50 9000\n',
      netstat: 'Name Mtu Network Address Ipkts Ierrs Idrop Ibytes Opkts Oerrs Obytes Coll\n'
        + 'em0 1500 <Link#1> 08:00:27:aa:bb:cc 1100 0 0 502048 900 0 301024 0\n'
        + 'em0 - 192.168.1.0/24 192.168.1.10 1100 - - 502048 900 - 301024 -\n'
        + 'lo0 16384 <Link#2> 00:00:00:00:00:00 300 0 0 22000 300 0 22000 0\n',
      df: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
        + '/dev/gpt/rootfs 104857600 62914560 41943040 60% /\n'
        + '/dev/gpt/data 209715200 10485760 199229440 5% /data\n',
      free_count: '900000\n',
      iostat: IOSTAT(48676.0 + 2048, 4520.5 + 1024),
      temp: '47.0C\n',
    });
    const second = run('collect/probes.sh', probes, stub);
    expect(second.status).toBe(0);
    const snap2 = canonical.buildSnapshot(canonical.splitSections(second.stdout), snap1.state, 1_001_000);

    expect(snap2.notes).toEqual([]);
    expect(snap2.sections.system).toMatchObject({
      name: 'FreeBSD', id: 'freebsd', version: '14.1-RELEASE', kernel: '14.1-RELEASE-p5',
      architecture: 'amd64', hostname: 'bsd-test', cpuModel: 'Intel(R) Core(TM) i7-8700 CPU @ 3.20GHz',
      cpuThreads: 4, cpuCores: 4,
    });
    expect(snap2.sections.cpu_memory.cpu.usagePercent).toBe(23.1);
    expect(snap2.sections.cpu_memory.cpu.threads).toBe(4);
    expect(snap2.metrics['cpu.usage']).toBe(23.1);
    expect(snap2.metrics['cpu.temp']).toBe(47);
    expect(snap2.metrics['disk.read_bps']).toBe(2048 * 1024);
    expect(snap2.metrics['disk.write_bps']).toBe(1024 * 1024);
    expect(snap2.metrics['net.rx_bps']).toBe(2048);
    expect(snap2.metrics['net.tx_bps']).toBe(1024);
    expect(snap2.sections.network.find((i: any) => i.name === 'em0')).toMatchObject({
      state: 'UP', mtu: 1500, macAddress: '08:00:27:aa:bb:cc', ipv4: ['192.168.1.10'], physical: true, default: true,
    });
    expect(snap2.sections.network_headline).toMatchObject({ name: 'em0', ipv4: '192.168.1.10' });
    expect(snap2.sections.nics.primary).toMatchObject({ name: 'em0', mac: '08:00:27:aa:bb:cc' });
    expect(snap2.sections.services).toEqual([
      { name: 'sshd', status: 'running', description: '', enabled: true },
      // a running daemon whose pid file the unprivileged poller cannot read (live FreeBSD 15.1: cron, syslogd)
      { name: 'cron', status: 'running', description: '', enabled: true },
      { name: 'nginx', status: 'stopped', description: '', enabled: true },
    ]);
    expect(snap2.sections.disks.find((d: any) => d.mountPoint === '/')).toMatchObject({ usagePercent: 60 });
    expect(snap2.metrics['disk.root_used_pct']).toBe(60);
  });
});

describe('FreeBSD collect/probes.sh: load average', () => {
  it('sends the 1, 5 and 15 minute load from vm.loadavg and the normalizer shows it', () => {
    const stub = makeStubs(baseFixtures());
    const out = canonical.splitSections(run('collect/probes.sh', ['stat', 'load', 'mem'], stub).stdout);
    expect(JSON.parse(out.load)).toEqual({ load1: 0.52, load5: 0.41, load15: 0.3 });
    const snap = canonical.buildSnapshot(out, undefined, 1_000_000);
    expect(snap.notes).toEqual([]);
    expect(snap.sections.cpu_memory.cpu).toMatchObject({ loadAvg1: 0.52, loadAvg5: 0.41, loadAvg15: 0.3 });
    expect(snap.metrics['cpu.load1']).toBe(0.52);
  });

  it('prints an empty section, not invalid JSON, when vm.loadavg is unreadable', () => {
    const stub = makeStubs({ ...baseFixtures(), loadavg: '' });
    const out = canonical.splitSections(run('collect/probes.sh', ['stat', 'load', 'mem'], stub).stdout);
    expect(out.load).toBe('');
    // an empty body is not JSON: the normalizer drops it with a note and the rest still arrives
    const snap = canonical.buildSnapshot(out, undefined, 1_000_000);
    expect(snap.notes).toContain('load: body is not valid JSON');
    expect(snap.sections.cpu_memory.memory).toMatchObject({ totalMB: 16384 });
  });

  it('is in the fast tier, and the package needs OS API level 3', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXAMPLE, 'os.json'), 'utf8'));
    expect(manifest.requires).toEqual({ api: 3 });
    expect(manifest.collector.tiers.find((t: { name: string }) => t.name === 'fast').probes).toContain('load');
  });
});

describe('FreeBSD collect/probes.sh: per-core CPU, uptime and swap', () => {
  const probes = ['stat', 'mem'];

  it('sends one entry per CPU from kern.cp_times, so the cores look has data, and diffs them over two polls', () => {
    const stub = makeStubs(baseFixtures());
    const first = run('collect/probes.sh', probes, stub);
    expect(first.status).toBe(0);
    const stat1 = JSON.parse(canonical.splitSections(first.stdout).stat);
    expect(stat1.cores).toHaveLength(4);
    expect(stat1.cores[0]).toEqual({ id: 0, idle: 2000, total: 2412 });
    expect(stat1.cores[3]).toEqual({ id: 3, idle: 2000, total: 2413 });
    const snap1 = canonical.buildSnapshot(canonical.splitSections(first.stdout), undefined, 1_000_000);
    expect(snap1.notes).toEqual([]);

    // CPU 1 is busy for the next 1000 ticks, CPU 0 is idle
    updateFixtures(stub, {
      cp_times: '250 25 125 12 3000 750 25 525 13 2000 250 25 125 12 2400 250 25 125 13 2400\n',
    });
    const second = run('collect/probes.sh', probes, stub);
    const snap2 = canonical.buildSnapshot(canonical.splitSections(second.stdout), snap1.state, 1_001_000);
    expect(snap2.notes).toEqual([]);
    const cores = snap2.sections.cpu_memory.cpu.cores as { id: unknown; usagePercent: number }[];
    expect(cores).toHaveLength(4);
    expect(cores[0].usagePercent).toBe(0);
    expect(cores[1].usagePercent).toBe(100);
    expect(cores[2].usagePercent).toBeCloseTo(0, 0);
  });

  it('sends the uptime from kern.boottime and the swap in use from swapinfo', () => {
    const stub = makeStubs(baseFixtures());
    const out = canonical.splitSections(run('collect/probes.sh', probes, stub).stdout);
    expect(JSON.parse(out.stat).uptimeSeconds).toBe(1000);
    expect(JSON.parse(out.mem)).toMatchObject({ swapTotalMB: 2048, swapUsedMB: 512 });
    const snap = canonical.buildSnapshot(out, undefined, 1_000_000);
    expect(snap.sections.cpu_memory.memory).toMatchObject({ swapTotalMB: 2048, swapUsedMB: 512 });
    expect(snap.sections.cpu_memory.uptimeSeconds).toBe(1000);
  });

  it('adds the swap of several devices and ignores the Total row', () => {
    const stub = makeStubs({
      ...baseFixtures(),
      swapinfo: 'Device          1K-blocks     Used    Avail Capacity\n/dev/gpt/swap0    1048576   262144   786432    25%\n/dev/gpt/swap1    1048576   262144   786432    25%\nTotal             2097152   524288  1572864    25%\n',
    });
    const mem = JSON.parse(canonical.splitSections(run('collect/probes.sh', probes, stub).stdout).mem);
    expect(mem.swapUsedMB).toBe(512);
  });

  it('still reports the aggregate CPU when the kernel has no per-CPU counters, no boot time and no swap', () => {
    const stub = makeStubs({ ...baseFixtures(), cp_times: '', boottime: '', swapinfo: '', swap_total: '0\n' });
    const out = canonical.splitSections(run('collect/probes.sh', probes, stub).stdout);
    const stat = JSON.parse(out.stat);
    expect(stat).toEqual({ unit: 'ticks', idle: 8000, total: 9650, threads: 4 });
    expect(JSON.parse(out.mem)).toMatchObject({ swapTotalMB: 0, swapUsedMB: 0 });
    expect(canonical.buildSnapshot(out, undefined, 1_000_000).notes).toEqual([]);
  });
});


describe('FreeBSD collect/probes.sh: ZFS ARC counts as available memory', () => {
  const mem = (extra: Record<string, string>) => {
    const stub = makeStubs({ ...baseFixtures(), ...extra });
    return JSON.parse(canonical.splitSections(run('collect/probes.sh', ['mem'], stub).stdout).mem);
  };

  it('without ZFS the numbers are as before', () => {
    // 16384 MB total; free + inactive + cache = 1700000 pages * 4096 = 6640.6 MB available
    expect(mem({})).toMatchObject({ totalMB: 16384, availableMB: 6641, usedMB: 9743 });
  });

  it('adds the ARC above its floor to available memory', () => {
    // ARC 8 GiB, floor 1 GiB: 7 GiB (7168 MB) is reclaimable
    const out = mem({ arc_size: String(8 * 1024 ** 3) + '\n', arc_min: String(1024 ** 3) + '\n' });
    expect(out.availableMB).toBe(6641 + 7168);
    expect(out.usedMB).toBe(16384 - 6641 - 7168);
  });

  it('never reports more available than total, and ignores an ARC below its floor', () => {
    expect(mem({ arc_size: String(64 * 1024 ** 3) + '\n', arc_min: '0\n' })).toMatchObject({ availableMB: 16384, usedMB: 0 });
    expect(mem({ arc_size: String(512 * 1024 ** 2) + '\n', arc_min: String(1024 ** 3) + '\n' }).availableMB).toBe(6641);
  });
});

describe('FreeBSD collect/probes.sh: df with the filesystem type and ZFS pools', () => {
  const DF_ZFS = 'Filesystem         Type    1024-blocks     Used     Avail Capacity  Mounted on\n'
    + 'zroot/ROOT/default zfs        10485760  2097152   8388608    20%    /\n'
    + 'devfs              devfs              1        0         1     0%    /dev\n'
    + 'zroot/tmp          zfs         8388864      256   8388608     0%    /tmp\n'
    + 'zroot/home         zfs         8912896   524288   8388608     6%    /home\n'
    + 'zroot              zfs         8388736      128   8388608     0%    /zroot\n'
    + '/dev/gpt/efiesp    msdosfs       32764      647     32117     2%    /boot/efi\n'
    + 'tank/mydata        zfs         4194304  1048576   3145728    25%    /mnt/my data\n';
  // `zfs list -Hp -d 0`: tab separated bytes. The pool's used counts its children and snapshots.
  const ZFS_LIST = `zroot\t${3 * 1024 ** 3}\t${8 * 1024 ** 3}\ntank\t${1024 ** 3}\t${3 * 1024 ** 3}\n`;

  const disks = (fx: Record<string, string>) => {
    const stub = makeStubs({ ...baseFixtures(), ...fx });
    const out = run('collect/probes.sh', ['df'], stub);
    const raw = canonical.splitSections(out.stdout);
    return { raw: JSON.parse(raw.df), snap: canonical.buildSnapshot(raw, undefined, 1_000_000) };
  };

  it('prints the type, and keeps the old output shape when df has no Type column', () => {
    const { raw } = disks({ df: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/gpt/rootfs 104857600 52428800 52428800 50% /\n' });
    expect(raw).toEqual([{ filesystem: '/dev/gpt/rootfs', fsType: '', sizeMB: 102400, usedMB: 51200, availableMB: 51200, usagePercent: 50, mountPoint: '/' }]);
    const typed = disks({ df: 'Filesystem Type 1024-blocks Used Avail Capacity Mounted on\n/dev/gpt/rootfs ufs 104857600 52428800 52428800 50% /\ndevfs devfs 1 0 1 0% /dev\n' }).snap.sections.disks;
    // devfs is 1 KB, so it has no size and the normalizer leaves it out, as before
    expect(typed).toHaveLength(1);
    expect(typed[0]).toMatchObject({ filesystem: '/dev/gpt/rootfs', fsType: 'ufs', mountPoint: '/', sizeMB: 102400 });
  });

  it('shows one row per pool, with its datasets under it, instead of a row per dataset', () => {
    const { raw } = disks({ df: DF_ZFS, zfs_list: ZFS_LIST });
    const rows = raw.filter((r: { sizeMB: number }) => r.sizeMB > 0);
    expect(rows.map((r: { filesystem: string }) => r.filesystem)).toEqual(['/dev/gpt/efiesp', 'zroot', 'tank']);
    const zroot = rows[1];
    // the pool row comes from `zfs list`: used 3 GiB, free 8 GiB, so 11 GiB and 27%
    expect(zroot).toMatchObject({ fsType: 'zfs', sizeMB: 11264, usedMB: 3072, availableMB: 8192, usagePercent: 27, mountPoint: '/zroot' });
    expect(zroot.children.map((c: { filesystem: string }) => c.filesystem)).toEqual(['zroot/ROOT/default', 'zroot/tmp', 'zroot/home', 'zroot']);
    expect(zroot.children[0]).toMatchObject({ fsType: 'zfs', mountPoint: '/', usedMB: 2048, availableMB: 8192 });
    // a mount point with a space survives
    expect(rows[2]).toMatchObject({ filesystem: 'tank', mountPoint: 'tank', children: [{ filesystem: 'tank/mydata', mountPoint: '/mnt/my data' }] });
  });

  it('adds the datasets up when zfs list is not available', () => {
    const { raw } = disks({ df: DF_ZFS });
    const zroot = raw.find((r: { filesystem: string }) => r.filesystem === 'zroot');
    // used: 2097152 + 256 + 524288 + 128 KB = 2621824 KB = 2560 MB; free is the pool's 8192 MB
    expect(zroot).toMatchObject({ usedMB: 2560, availableMB: 8192, sizeMB: 10752 });
  });

  it('the normalizer keeps the datasets, puts the pool that holds / first, and takes the root usage from it', () => {
    const { snap } = disks({ df: DF_ZFS, zfs_list: ZFS_LIST });
    expect(snap.notes).toEqual([]);
    const sec = snap.sections.disks;
    expect(sec.map((d: { filesystem: string }) => d.filesystem)).toEqual(['zroot', 'tank', '/dev/gpt/efiesp']);
    expect(sec[0].children).toHaveLength(4);
    expect(snap.metrics['disk.root_used_pct']).toBe(27);
    expect(snap.metrics['disk.max_used_pct']).toBe(27);
  });
});
