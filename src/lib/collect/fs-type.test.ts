import { describe, it, expect } from 'vitest';
import { normalizeFsType } from './fs-type';
import linux from './linux';
import windows from './windows';
import canonical from '../os/normalizers/canonical';

describe('normalizeFsType', () => {
  it('lower-cases and trims, and gives an empty string when the type is unknown', () => {
    expect(normalizeFsType('NTFS')).toBe('ntfs');
    expect(normalizeFsType(' ReFS ')).toBe('refs');
    expect(normalizeFsType('ext4')).toBe('ext4');
    for (const v of [undefined, null, 5, '', '-', 'a b', {}]) expect(normalizeFsType(v)).toBe('');
  });
});

describe('fsType is the same shape on every OS', () => {
  it('Linux df -T', () => {
    const rows = (linux as any)._parsers.parseDf('/dev/sda2 EXT4 102400000 51200000 51200000 50% /\ntank zfs 2048000 1024000 1024000 50% /tank pool');
    expect(rows.map((r: any) => [r.fsType, r.mountPoint])).toEqual([['ext4', '/'], ['zfs', '/tank pool']]);
  });

  it('Windows volumes, including one with no filesystem (RAW)', () => {
    const snap = (windows as any).buildSnapshot({
      df: JSON.stringify([
        { id: 'C:', fs: 'NTFS', size: 100 * 1048576, free: 25 * 1048576, label: 'OS' },
        { id: 'E:', fs: null, size: 50 * 1048576, free: 50 * 1048576 },
        { id: 'F:', fs: 'exFAT', size: 50 * 1048576, free: 10 * 1048576 },
      ]),
    }, null, 0);
    expect(snap.sections.disks.map((d: any) => [d.mountPoint, d.fsType])).toEqual([['C:', 'ntfs'], ['E:', ''], ['F:', 'exfat']]);
  });

  it('an OS package df section, including the datasets under a ZFS pool', () => {
    const notes: string[] = [];
    const rows = (canonical as any)._internal.normalizeDf([
      { filesystem: '/dev/ada0p2', fsType: 'UFS', sizeMB: 1000, usedMB: 500, availableMB: 500, mountPoint: '/' },
      { filesystem: 'tank', fsType: 'ZFS', sizeMB: 2000, usedMB: 1000, availableMB: 1000, mountPoint: '/tank',
        children: [{ filesystem: 'tank/a', fsType: 'ZFS', sizeMB: 2000, usedMB: 10, availableMB: 1990, mountPoint: '/tank/a' },
                   { filesystem: 'tank/b', sizeMB: 2000, usedMB: 10, availableMB: 1990, mountPoint: '/tank/b' }] },
      { filesystem: 'x', fsType: 'a b', sizeMB: 10, usedMB: 1, availableMB: 9, mountPoint: '/x' },
    ], notes);
    expect(rows.map((r: any) => r.fsType)).toEqual(['ufs', 'zfs', '']);
    expect(rows[1].children.map((c: any) => c.fsType)).toEqual(['zfs', '']);
  });
});
