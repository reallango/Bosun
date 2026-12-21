/**
 * The Windows datasets part A produces, as fixtures for the File Manager tests. No script is needed to test the
 * browser: these shapes are the data contract the block renders.
 */
import type { FileItem, FileRoot, FilesCapabilities, FileListing } from '@/lib/widgets/runtime/files';

export const WINDOWS_CAPABILITIES: FilesCapabilities = {
  ok: true,
  platform: 'windows',
  pathStyle: 'windows',
  family: 'powershell',
  zip: true,
  unzip: true,
  tar: true,
  gzip: true,
  acl: true,
  linkCreate: false,
  chmod: false,
  chown: false,
  terminal: false,
};

export const WINDOWS_ROOTS: { roots: FileRoot[] } = {
  roots: [
    { name: 'C:', path: 'C:\\', label: 'System', drive: 'fixed', free: 100 * 1024 ** 3, total: 500 * 1024 ** 3 },
    { name: 'D:', path: 'D:\\', label: 'Data', drive: 'fixed', free: 20 * 1024 ** 3, total: 100 * 1024 ** 3 },
    { name: 'E:', path: 'E:\\', label: 'USB', drive: 'removable', free: 4 * 1024 ** 3, total: 32 * 1024 ** 3 },
    { name: 'Z:', path: '\\\\server\\share', label: 'Team', drive: 'network' },
  ],
};

export const WINDOWS_ITEMS: FileItem[] = [
  { name: 'Users', kind: 'dir', size: 0, modified: 1_700_000_000, mode: '', owner: '', group: '' },
  { name: 'Windows', kind: 'dir', size: 0, modified: 1_700_000_000, mode: '', owner: '', group: '', hidden: true, system: true },
  { name: 'notes.txt', kind: 'file', size: 2048, modified: 1_700_000_100, mode: '', owner: '', group: '' },
  { name: 'readonly.txt', kind: 'file', size: 10, modified: 1_700_000_100, mode: '', owner: '', group: '', readonly: true },
  { name: 'Projects', kind: 'link', link: 'junction', target: 'C:\\Work\\Projects', size: 0, modified: 1_700_000_200, mode: '', owner: '', group: '' },
  { name: 'outside', kind: 'link', link: 'symlink', target: 'D:\\Elsewhere', size: 0, modified: 1_700_000_200, mode: '', owner: '', group: '', outside: true },
  { name: 'stale', kind: 'link', link: 'symlink', target: 'C:\\Gone', size: 0, modified: 1_700_000_200, mode: '', owner: '', group: '', broken: true },
];

export const WINDOWS_LISTING: FileListing = {
  path: 'C:\\',
  items: WINDOWS_ITEMS,
  free: 100 * 1024 ** 3,
  fs_total: 500 * 1024 ** 3,
};
