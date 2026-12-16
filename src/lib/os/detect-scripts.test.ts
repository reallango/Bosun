import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { parseDetectOutput } from './detect-output';
import * as linux from '@/lib/collect/linux';

/**
 * Runs the Linux package's detection script against fixture roots (BOSUN_FS_ROOT is a test hook only) and compares
 * the parsed output with the old TypeScript detection logic, ported below as the oracle.
 */

const SCRIPT = path.join(process.cwd(), 'os', 'linux', 'detect.sh');
const KERNEL = execFileSync('uname', ['-r'], { encoding: 'utf8' }).trim();
const tempDirs: string[] = [];

interface Fixture {
  name: string;
  files: Record<string, string>;
  lscpu?: string;
}

const CPUINFO = [
  'processor\t: 0',
  'vendor_id\t: GenuineIntel',
  'model name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz',
  'cpu MHz\t\t: 2400.000',
  '',
].join('\n');

const LSCPU = [
  'Architecture:          x86_64',
  'Model name:            AMD EPYC 7763 64-Core Processor',
  'CPU(s):                8',
  '',
].join('\n');

const MEMINFO = 'MemTotal:       16384000 kB\nMemFree:        1000000 kB\n';

function osRelease(id: string, version = '', codename = ''): string {
  return `NAME="Fixture"\nID=${id}\nVERSION_ID="${version}"\nVERSION_CODENAME=${codename}\n`;
}

function writeFixture(fixture: Fixture): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-detect-'));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(fixture.files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  if (fixture.lscpu !== undefined) {
    const full = path.join(root, 'usr', 'bin', 'lscpu');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `#!/bin/sh\ncat <<'BOSUN_LSCPU'\n${fixture.lscpu}BOSUN_LSCPU\n`);
    fs.chmodSync(full, 0o755);
  }
  return root;
}

/** The old `detectLinux` logic, operating on the raw outputs its commands produced. */
function oldDetectLinux(input: {
  unraid: string | null;
  osRelease: string;
  kernel: string;
  cpu: string;
  meminfo: string;
}) {
  let osType = 'generic';
  let osVer = '';
  let osCn = '';
  if (input.unraid !== null && input.unraid.trim()) {
    osType = 'unraid';
    osVer = input.unraid.match(/version="?([^"\n]+)"?/)?.[1] || '';
  } else {
    const p: Record<string, string> = {};
    input.osRelease.split('\n').forEach(line => {
      const [k, ...v] = line.split('=');
      if (k && v.length) p[k.trim()] = v.join('=').replace(/"/g, '').trim();
    });
    const id = (p['ID'] || '').toLowerCase();
    osType = ['ubuntu', 'pop', 'linuxmint'].includes(id) ? 'ubuntu' : ['debian', 'raspbian'].includes(id) ? 'debian' : id || 'generic';
    osVer = p['VERSION_ID'] || '';
    osCn = p['VERSION_CODENAME'] || '';
  }
  let cpuModel = 'Unknown';
  let cores = 1;
  input.cpu.split('\n').forEach(line => {
    if (line.startsWith('Model name:')) cpuModel = line.split(':')[1]?.trim() || cpuModel;
    if (line.startsWith('CPU(s):')) cores = parseInt(line.split(':')[1]?.trim() || '1', 10);
  });
  const mm = input.meminfo.match(/MemTotal:\s+(\d+)/);
  const ram = mm ? Math.round(parseInt(mm[1], 10) / 1024) : 0;
  return {
    os_type: osType,
    os_version: osVer,
    os_codename: osCn,
    kernel_version: input.kernel.trim(),
    cpu_model: cpuModel,
    cpu_cores: cores,
    total_ram_mb: ram,
  };
}

function expected(fixture: Fixture) {
  const unraid = fixture.files['etc/unraid-version'];
  return oldDetectLinux({
    unraid: unraid === undefined ? null : unraid,
    osRelease: fixture.files['etc/os-release'] || '',
    kernel: KERNEL,
    cpu: fixture.lscpu !== undefined ? fixture.lscpu : (fixture.files['proc/cpuinfo'] || ''),
    meminfo: fixture.files['proc/meminfo'] || '',
  });
}

function run(fixture: Fixture) {
  const root = writeFixture(fixture);
  const res = spawnSync('sh', [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, BOSUN_FS_ROOT: root },
  });
  expect(res.status, res.stderr).toBe(0);
  return { parsed: parseDetectOutput(res.stdout), expected: expected(fixture) };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const FIXTURES: Fixture[] = [
  {
    name: 'ubuntu',
    files: { 'etc/os-release': osRelease('ubuntu', '24.04', 'noble'), 'proc/cpuinfo': CPUINFO, 'proc/meminfo': MEMINFO },
    lscpu: LSCPU,
  },
  {
    name: 'debian (no lscpu, cpuinfo fallback)',
    files: { 'etc/os-release': osRelease('debian', '12', 'bookworm'), 'proc/cpuinfo': CPUINFO, 'proc/meminfo': MEMINFO },
  },
  {
    name: 'raspbian',
    files: { 'etc/os-release': osRelease('raspbian', '11', 'bullseye'), 'proc/cpuinfo': CPUINFO, 'proc/meminfo': MEMINFO },
  },
  {
    name: 'pop',
    files: { 'etc/os-release': osRelease('pop', '22.04', 'jammy'), 'proc/cpuinfo': CPUINFO, 'proc/meminfo': MEMINFO },
  },
  {
    name: 'linuxmint',
    files: { 'etc/os-release': osRelease('linuxmint', '21.3', 'virginia'), 'proc/cpuinfo': CPUINFO, 'proc/meminfo': MEMINFO },
  },
  {
    name: 'alpine',
    files: { 'etc/os-release': osRelease('alpine', '3.20', ''), 'proc/cpuinfo': CPUINFO, 'proc/meminfo': MEMINFO },
    lscpu: LSCPU,
  },
  {
    name: 'fedora',
    files: { 'etc/os-release': osRelease('fedora', '40', ''), 'proc/cpuinfo': CPUINFO, 'proc/meminfo': MEMINFO },
    lscpu: LSCPU,
  },
  {
    name: 'unraid wins over os-release',
    files: {
      'etc/unraid-version': 'NAME="Unraid"\nversion="6.12.4"\n',
      'etc/os-release': osRelease('slackware', '15.0', ''),
      'proc/cpuinfo': CPUINFO,
      'proc/meminfo': MEMINFO,
    },
  },
  {
    name: 'empty unraid-version falls through',
    files: {
      'etc/unraid-version': '',
      'etc/os-release': osRelease('ubuntu', '22.04', 'jammy'),
      'proc/cpuinfo': CPUINFO,
      'proc/meminfo': MEMINFO,
    },
  },
  {
    name: 'leading-zero MemTotal',
    files: {
      'etc/os-release': osRelease('ubuntu', '24.04', 'noble'),
      'proc/cpuinfo': CPUINFO,
      'proc/meminfo': 'MemTotal:       00016384000 kB\n',
    },
  },
  {
    name: 'no os-release',
    files: { 'proc/cpuinfo': CPUINFO, 'proc/meminfo': MEMINFO },
  },
  {
    name: 'no lscpu and no os-release',
    files: { 'proc/meminfo': MEMINFO },
  },
  {
    name: 'unraid 7 (ID="unraid-os")',
    files: {
      'etc/unraid-version': 'NAME="Unraid"\nversion="7.4.1"\n',
      'etc/os-release': 'NAME="Unraid"\nID="unraid-os"\nID_LIKE="slackware"\nVERSION_ID="7.4.1"\n',
      'proc/cpuinfo': CPUINFO,
      'proc/meminfo': MEMINFO,
    },
  },
  {
    name: 'empty files',
    files: { 'etc/os-release': '', 'proc/cpuinfo': '', 'proc/meminfo': '' },
  },
];

describe('os/linux/detect.sh', () => {
  it.each(FIXTURES)('matches the old detection logic: $name', fixture => {
    const { parsed, expected: old } = run(fixture);
    expect(parsed).toEqual(old);
  });

  it('maps the ubuntu family and reads lscpu and meminfo', () => {
    const fixture = FIXTURES[0];
    const { parsed } = run(fixture);
    expect(parsed).toMatchObject({
      os_type: 'ubuntu',
      os_version: '24.04',
      os_codename: 'noble',
      kernel_version: KERNEL,
      cpu_model: 'AMD EPYC 7763 64-Core Processor',
      cpu_cores: 8,
      total_ram_mb: 16000,
    });
  });

  it('uses the old defaults for an empty fixture', () => {
    const { parsed } = run(FIXTURES[FIXTURES.length - 1]);
    expect(parsed).toMatchObject({
      os_type: 'generic',
      os_version: '',
      os_codename: '',
      kernel_version: KERNEL,
      cpu_model: 'Unknown',
      cpu_cores: 1,
      total_ram_mb: 0,
    });
  });
});

const PROBES = path.join(process.cwd(), 'os', 'linux', 'collect', 'probes.sh');

/** Run the package `system` probe against a fixture root and parse it with the first-party normalizer. */
function runSystemProbe(fixture: Fixture) {
  const root = writeFixture(fixture);
  const res = spawnSync('sh', [PROBES, 'system'], {
    encoding: 'utf8',
    env: { ...process.env, BOSUN_FS_ROOT: root },
  });
  expect(res.status, res.stderr).toBe(0);
  const raw = linux.splitSections(res.stdout);
  const snapshot = linux.buildSnapshot(raw, {}, 0);
  return { raw, system: (snapshot.sections as Record<string, unknown>).system as { id?: string; unraid_array?: string } };
}

/** Run the legacy Linux collector script (the default collection mode) against a fixture root. */
function runLegacySystemProbe(fixture: Fixture) {
  const root = writeFixture(fixture);
  const res = spawnSync('sh', ['-s', 'system'], {
    input: linux.SCRIPT,
    encoding: 'utf8',
    env: { ...process.env, BOSUN_FS_ROOT: root },
  });
  expect(res.status, res.stderr).toBe(0);
  const raw = linux.splitSections(res.stdout);
  const snapshot = linux.buildSnapshot(raw, {}, 0);
  return { raw, system: (snapshot.sections as Record<string, unknown>).system as { id?: string; unraid_array?: string } };
}

describe('the poller system probe reports the same os_type as detect.sh', () => {
  it.each(FIXTURES)('agrees with detect.sh: $name', fixture => {
    const detected = run(fixture).parsed.os_type;
    expect(runSystemProbe(fixture).system.id).toBe(detected);
    expect(runLegacySystemProbe(fixture).system.id).toBe(detected);
  });

  it('reports unraid, not the os-release id unraid-os', () => {
    const fixture = FIXTURES.find(f => f.name.includes('unraid 7'))!;
    for (const probe of [runSystemProbe, runLegacySystemProbe]) {
      const { raw, system } = probe(fixture);
      expect((raw as Record<string, string>).system).toContain('@@OSTYPE unraid');
      expect(system.id).toBe('unraid');
    }
  });

  it('falls back to the os-release ID when an older probe file prints no @@OSTYPE', () => {
    const snapshot = linux.buildSnapshot({ system: 'ID="pop"\n@@KERNEL 6.1\n' }, {}, 0);
    expect((snapshot.sections.system as { id?: string }).id).toBe('pop');
    const unraid = linux.buildSnapshot({ system: 'ID="unraid-os"\n@@KERNEL 6.1\n' }, {}, 0);
    expect((unraid.sections.system as { id?: string }).id).toBe('unraid-os');
  });
});

describe('the poller system probe reports the Unraid array state', () => {
  const unraid = (varIni?: string, at = 'usr/local/emhttp/state/var.ini'): Fixture => ({
    name: 'unraid array',
    files: {
      'etc/unraid-version': 'NAME="Unraid"\nversion="7.4.1"\n',
      'etc/os-release': 'NAME="Unraid"\nID="unraid-os"\n',
      'proc/cpuinfo': CPUINFO,
      'proc/meminfo': MEMINFO,
      ...(varIni === undefined ? {} : { [at]: varIni }),
    },
  });

  it('reads started from mdState="STARTED" and fsState="Started"', () => {
    const fixture = unraid('mdState="STARTED"\nfsState="Started"\n');
    expect(runSystemProbe(fixture).system.unraid_array).toBe('started');
    expect(runLegacySystemProbe(fixture).system.unraid_array).toBe('started');
  });

  it('reads stopped from mdState="STOPPED" and fsState="Stopped"', () => {
    expect(runSystemProbe(unraid('mdState="STOPPED"\nfsState="Stopped"\n')).system.unraid_array).toBe('stopped');
  });

  it('treats any other mdState as stopped, and STARTED with a stopped fsState too', () => {
    expect(runSystemProbe(unraid('mdState="STOPPING"\nfsState="Stopped"\n')).system.unraid_array).toBe('stopped');
    expect(runSystemProbe(unraid('mdState="Not started"\nfsState="Stopped"\n')).system.unraid_array).toBe('stopped');
    expect(runSystemProbe(unraid('mdState="STARTED"\nfsState="Stopped"\n')).system.unraid_array).toBe('stopped');
  });

  it('falls back to /var/local/emhttp/var.ini', () => {
    expect(runSystemProbe(unraid('mdState="STARTED"\nfsState="Started"\n', 'var/local/emhttp/var.ini')).system.unraid_array).toBe('started');
  });

  it('reports unknown when var.ini is missing', () => {
    expect(runSystemProbe(unraid()).system.unraid_array).toBe('unknown');
  });

  it('does not report it on plain Linux', () => {
    const fixture = FIXTURES.find(f => f.name === 'ubuntu')!;
    const { raw, system } = runSystemProbe(fixture);
    expect((raw as Record<string, string>).system).not.toContain('@@UNRAID_ARRAY');
    expect('unraid_array' in system).toBe(false);
  });
});
