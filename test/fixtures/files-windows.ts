/**
 * The Windows datasets part A produces, as fixtures for the File Manager tests. No script is needed to test the
 * browser: these shapes are the data contract the block renders.
 */
import type { FileItem, FileReadResult, FileRoot, FilesCapabilities, FileListing } from '@/lib/widgets/runtime/files';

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
    { name: 'C:', path: 'C:\\', label: '', drive: 'fixed', free: 100 * 1024 ** 3, total: 500 * 1024 ** 3 },
    { name: 'D:', path: 'D:\\', label: 'Data', drive: 'fixed', free: 20 * 1024 ** 3, total: 100 * 1024 ** 3 },
    { name: 'E:', path: 'E:\\', label: 'USB', drive: 'removable', free: 4 * 1024 ** 3, total: 32 * 1024 ** 3 },
    { name: 'Z:', path: '\\\\server\\share', label: 'Team', drive: 'network' },
  ],
};

/** A jail host: the only root is a folder, so Up must leave it for the drives level instead of reaching C:\. */
export const WINDOWS_JAIL_ROOTS: { roots: FileRoot[] } = {
  roots: [
    { name: 'bosun-sweep-scratch', path: 'C:\\bosun-sweep-scratch', label: '', drive: 'fixed', free: 50 * 1024 ** 3, total: 500 * 1024 ** 3 },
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

export const WINDOWS_JAIL_LISTING: FileListing = {
  path: 'C:\\bosun-sweep-scratch',
  items: WINDOWS_ITEMS,
  free: 50 * 1024 ** 3,
  fs_total: 500 * 1024 ** 3,
};

export const WINDOWS_LISTING: FileListing = {
  path: 'C:\\',
  items: WINDOWS_ITEMS,
  free: 100 * 1024 ** 3,
  fs_total: 500 * 1024 ** 3,
};

/** A read result as the live Windows scripts report it: plural `newlines`, and `utf8-bom` for a BOM file. */
export const WINDOWS_READ_RESULT: FileReadResult = {
  path: 'C:\\Users\\me\\notes.txt',
  content: 'one\r\ntwo\r\n',
  encoding: 'utf8-bom',
  newlines: 'crlf',
};

/** The read-only NTFS permissions of one file, as the `acl` dataset reports them. */
export const WINDOWS_ACL = {
  ok: true,
  path: 'C:\\notes.txt',
  owner: 'BOSUN-VM\\bosun-user',
  group: 'BOSUN-VM\\None',
  inheritance: true,
  protected: false,
  etag: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
  aces: [
    { principal: 'BOSUN-VM\\bosun-user', sid: 'S-1-5-21-1111111111-2222222222-3333333333-1001', type: 'allow', rights: ['FullControl'], mask: 2032127, inherited: false, appliesTo: ['ThisFolderOnly'], applies_to: 'ThisFolderOnly' },
    { principal: 'BUILTIN\\Users', sid: 'S-1-5-32-545', type: 'allow', rights: ['ReadAndExecute'], mask: 1179817, inherited: true, appliesTo: ['Subfolders', 'Files'], applies_to: 'ThisFolderSubfoldersFiles' },
  ],
};
