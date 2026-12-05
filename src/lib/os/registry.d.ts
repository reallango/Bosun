/** Types for the PlatformAdapter registry (src/lib/os/registry.js). */
import type { PlatformAdapter } from './adapter';

export { NO_SUDO_MARKER } from './adapter';

export class UnknownPlatformError extends Error {
  code: 'UNKNOWN_PLATFORM';
  status: 409;
  platform: string;
}

export function findAdapter(platform?: string | null): PlatformAdapter | null;
export function hasAdapter(platform?: string | null): boolean;
export function getAdapter(platform?: string | null): PlatformAdapter;
export function listAdapters(): PlatformAdapter[];
export function clearAdapterCache(): void;
