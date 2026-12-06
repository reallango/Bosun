/**
 * Platform ids at the application layer. `servers.platform` is a string that must name an installed OS package;
 * an empty value means the default `linux`.
 */
import { findAdapter, listAdapters } from './registry';

export type PlatformId = string;

export const DEFAULT_PLATFORM_ID: PlatformId = 'linux';

/** Every installed OS package id, in id order. */
export function availablePlatformIds(): PlatformId[] {
  return listAdapters().map(adapter => adapter.id);
}

/** The id a value names; null, undefined and '' mean the default `linux`. */
export function platformOrDefault(value: unknown): PlatformId {
  if (value === null || value === undefined || value === '') return DEFAULT_PLATFORM_ID;
  return String(value);
}

/** Whether a value names an installed OS package (`null`/`undefined`/`''` mean `linux`). */
export function isKnownPlatform(value: unknown): boolean {
  return findAdapter(value === null || value === undefined || value === '' ? null : String(value)) !== null;
}

/** The message for a value that names no installed OS package, listing the ids that exist. */
export function unknownPlatformMessage(value: unknown): string {
  const id = platformOrDefault(value);
  const available = availablePlatformIds();
  return `Unknown platform "${id}"${available.length ? ` (available: ${available.join(', ')})` : ''}`;
}

export type PlatformValidation =
  | { ok: true; id: PlatformId }
  | { ok: false; message: string };

/** Validate a platform written by a person or an API caller. Empty/missing still means `linux`. */
export function validatePlatformInput(value: unknown): PlatformValidation {
  if (!isKnownPlatform(value)) return { ok: false, message: unknownPlatformMessage(value) };
  return { ok: true, id: platformOrDefault(value) };
}
