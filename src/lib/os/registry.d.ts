/** Types for the PlatformAdapter registry (src/lib/os/registry.js). */
import type { PlatformAdapter } from './adapter';

export { NO_SUDO_MARKER } from './adapter';
export function getAdapter(platform?: string | null): PlatformAdapter;
export function listAdapters(): PlatformAdapter[];
export function clearAdapterCache(): void;
