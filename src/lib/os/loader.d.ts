/** Types for the OS package loader (src/lib/os/loader.js). */
import type { OsManifest } from './adapter';

export const OS_ID_RE: RegExp;
export const FAMILIES: string[];
export const FILE_NAME_RE: RegExp;
export function osDir(): string;
export function validateOsManifest(
  raw: unknown,
  ctx?: { readFile?: (relPath: string) => string },
): { ok: true; value: OsManifest } | { ok: false; error: string };
export function loadOsPackages(dir?: string): Array<{ id: string; dir: string; manifest: OsManifest }>;
export function clearOsPackagesCache(): void;
export function readOsFile(id: string, relPath: string, dir?: string): string;
