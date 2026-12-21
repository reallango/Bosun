/**
 * The `app_config` keys and seeded defaults of the transfer limits. Kept apart from limits.ts so the migration can
 * seed the same values without importing a module that reads the database.
 */
import { DEFAULT_TRANSFER_LIMITS } from './types';

export const TRANSFER_LIMIT_KEYS = {
  maxBytes: 'transfer.max_bytes',
  maxFiles: 'transfer.max_files',
  maxFileBytes: 'transfer.max_file_bytes',
  maxConcurrent: 'transfer.max_concurrent',
  streams: 'transfer.streams',
  windowsMaxPath: 'transfer.windows_max_path',
  posixMaxPath: 'transfer.posix_max_path',
} as const;

export const TRANSFER_LIMIT_DEFAULTS: Array<[string, string, string]> = [
  [TRANSFER_LIMIT_KEYS.maxBytes, String(DEFAULT_TRANSFER_LIMITS.maxBytes), 'Largest cross-server transfer in bytes (default 200 GiB)'],
  [TRANSFER_LIMIT_KEYS.maxFiles, String(DEFAULT_TRANSFER_LIMITS.maxFiles), 'Most files in one cross-server transfer (default 200000)'],
  [TRANSFER_LIMIT_KEYS.maxFileBytes, String(DEFAULT_TRANSFER_LIMITS.maxFileBytes), 'Largest single file in a cross-server transfer (default 2 GiB; the File Manager upload action caps it)'],
  [TRANSFER_LIMIT_KEYS.maxConcurrent, String(DEFAULT_TRANSFER_LIMITS.maxConcurrent), 'Most cross-server transfers running at once per source or destination server (default 3)'],
  [TRANSFER_LIMIT_KEYS.streams, String(DEFAULT_TRANSFER_LIMITS.streams), 'Concurrent file streams inside one cross-server transfer (default 2)'],
  [TRANSFER_LIMIT_KEYS.windowsMaxPath, String(DEFAULT_TRANSFER_LIMITS.windowsMaxPath), 'Longest destination path on a Windows host (default 260)'],
  [TRANSFER_LIMIT_KEYS.posixMaxPath, String(DEFAULT_TRANSFER_LIMITS.posixMaxPath), 'Longest destination path on a POSIX host (default 4096)'],
];
