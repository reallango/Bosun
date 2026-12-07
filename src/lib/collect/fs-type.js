'use strict';

/**
 * The filesystem type of a disk row (`disks[].fsType`), the same on every OS: lower case, no whitespace, and an
 * empty string when the host did not say ("ext4", "xfs", "zfs", "ufs", "ntfs", "refs", "fat32", "exfat").
 * Linux and FreeBSD print lower case already; Windows reports "NTFS" or nothing at all for a RAW volume.
 */
function normalizeFsType(v) {
  if (typeof v !== 'string') return '';
  const t = v.trim().toLowerCase();
  return t === '-' || /\s/.test(t) ? '' : t;
}

module.exports = { normalizeFsType };
