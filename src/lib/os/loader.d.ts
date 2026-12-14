/** Types for the OS package loader (src/lib/os/loader.js). */
import type { OsManifest } from './adapter';

export interface ImageOsPackage {
  id: string;
  dir: string;
  manifest: OsManifest;
  /** SHA-256 of the normalized manifest and every file in the folder; comparable with `os_packages.content_hash`. */
  contentHash: string;
}

/** A package after the installed rows are applied: the image copy, or a database version. */
export interface EffectiveOsPackage {
  id: string;
  manifest: OsManifest;
  source: 'image' | 'db';
  /** The image folder, for an image copy. */
  dir?: string;
  /** The stored text files, for a database package. */
  files?: Record<string, string>;
  protected: boolean;
  installed: boolean;
  contentHash: string;
  /** Why the image copy is in force instead of an installed version, when it is. */
  fallbackReason: string | null;
}

export const OS_ID_RE: RegExp;
export const FAMILIES: string[];
export const FILE_NAME_RE: RegExp;
export const INSTALLED_SQL: string;
/** The OS API level at which `extends` was added. */
export const EXTENDS_API_LEVEL: number;
/** Manifest sections and fields a package inherits from its parent when it does not define them. */
export const INHERITED_SECTIONS: string[];
export const INHERITED_FIELDS: string[];
export function osDir(): string;
export function compareVersions(a: string, b: string): number;
export function validateOsManifest(
  raw: unknown,
  opts?: {
    source?: string;
    checkApi?: boolean;
    readFile?: (relPath: string) => string;
    resolveParent?: (id: string) => object | null | undefined;
    /** The manifest is already merged (a stored row); skip the parent lookup. */
    resolved?: boolean;
  },
): { ok: true; value: OsManifest } | { ok: false; error: string };
export function filesReader(files: Record<string, string> | null | undefined): (relPath: string) => string;
/** A reader for a package that may inherit files from its installed parent. */
export function extendedFilesReader(
  files: Record<string, string> | null | undefined,
  manifest: { extends?: string } | null | undefined,
  dir?: string,
): (relPath: string) => string;
export function loadImageOsPackages(dir?: string): ImageOsPackage[];
export function loadOsPackages(dir?: string): EffectiveOsPackage[];
export function clearOsPackagesCache(): void;
export function readOsFile(id: string, relPath: string, dir?: string): string;
export function readOsPackageFiles(pkg: ImageOsPackage): Record<string, string>;
/** SHA-256 of the normalized manifest and the files, with file names sorted so the hash is order-independent. */
export function hashPackageContent(manifest: OsManifest, files: Record<string, string>): string;
export function setInstalledSource(rows: Array<Record<string, unknown>>): void;
export function setAdapterCacheClearer(fn: (() => void) | null): void;
export function clearInstalledSource(): void;
/** Bumped each time the installed set changes; shared by every copy of the module in the process. */
export function getInstalledGeneration(): number;
export function refreshInstalled(
  queryFn: (sql: string) => Promise<Array<Record<string, unknown>>>,
): Promise<{ ok: boolean; count?: number; error?: string }>;
