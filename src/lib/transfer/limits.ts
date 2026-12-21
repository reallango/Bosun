/**
 * The configurable limits of a transfer. They live in `app_config` so an operator can change them without a rebuild;
 * the migration seeds the defaults below. Every value is clamped to a sane range, so a bad setting cannot disable a
 * safety check or ask for an unreasonable number of streams.
 */
import { getConfig } from '@/lib/db/migrations';
import { DEFAULT_TRANSFER_LIMITS, type TransferLimits } from './types';
import { TRANSFER_LIMIT_KEYS } from './limit-defaults';

export { TRANSFER_LIMIT_KEYS, TRANSFER_LIMIT_DEFAULTS } from './limit-defaults';

function numberValue(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Read the limits from `app_config`, falling back to the documented defaults. */
export async function loadTransferLimits(): Promise<TransferLimits> {
  const [maxBytes, maxFiles, maxFileBytes, maxConcurrent, streams, windowsMaxPath, posixMaxPath] = await Promise.all([
    getConfig(TRANSFER_LIMIT_KEYS.maxBytes),
    getConfig(TRANSFER_LIMIT_KEYS.maxFiles),
    getConfig(TRANSFER_LIMIT_KEYS.maxFileBytes),
    getConfig(TRANSFER_LIMIT_KEYS.maxConcurrent),
    getConfig(TRANSFER_LIMIT_KEYS.streams),
    getConfig(TRANSFER_LIMIT_KEYS.windowsMaxPath),
    getConfig(TRANSFER_LIMIT_KEYS.posixMaxPath),
  ]);
  const d = DEFAULT_TRANSFER_LIMITS;
  return {
    maxBytes: numberValue(maxBytes, d.maxBytes, 1, 10 * 1024 * 1024 * 1024 * 1024),
    maxFiles: numberValue(maxFiles, d.maxFiles, 1, 1_000_000),
    // The File Manager upload action itself caps a file at 2 GiB, so a setting cannot raise this above that.
    maxFileBytes: numberValue(maxFileBytes, d.maxFileBytes, 1, 2 * 1024 * 1024 * 1024),
    maxConcurrent: numberValue(maxConcurrent, d.maxConcurrent, 1, 20),
    streams: numberValue(streams, d.streams, 1, 8),
    windowsMaxPath: numberValue(windowsMaxPath, d.windowsMaxPath, 64, 32767),
    posixMaxPath: numberValue(posixMaxPath, d.posixMaxPath, 256, 32767),
  };
}
