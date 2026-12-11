/**
 * Database side of OS packages: install, upgrade, remove and list. Mirrors the widget package store
 * (`src/lib/widgets/package-store.ts`), with the protections the built-ins need:
 *
 *  - a `protected=1` package (the bundled Linux and Windows copies) cannot be removed;
 *  - an upload for a protected id must be newer than the image's version (the floor);
 *  - a third-party package that servers still use is refused unless the admin forces the removal.
 *
 * `os_packages` holds one row per installed package (manifest + extra files); `os_package_history` keeps the
 * versions a replace or remove overwrote.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import type { OsManifest } from './adapter';
import { osApiLevelProblem } from './api-level';
import { compareVersions, extendedFilesReader, hashPackageContent, loadImageOsPackages, loadOsPackages, validateOsManifest } from './loader';
import { osHistoryStatements, type OsPackageSource } from './package-history';
import { clearAdapterCache } from './registry';
import { refreshOsPackagesNow } from './web-source';

export type { OsPackageSource } from './package-history';

export class OsPackageError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'OS_PACKAGE_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface InstalledOsPackage {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  source: OsPackageSource;
  sourceRef: string | null;
  sourceRepo: string | null;
  manifest: OsManifest;
  files: Record<string, string>;
  protected: boolean;
  /** SHA-256 recorded at install time, comparable with an image package's `contentHash`. */
  contentHash: string | null;
  installedAt: string;
  updatedAt: string;
}

function parseFiles(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[name] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function toInstalled(row: Record<string, unknown>): InstalledOsPackage | null {
  let raw: unknown;
  try { raw = JSON.parse(String(row.manifest)); } catch { return null; }
  const source: OsPackageSource = row.source === 'bundled' ? 'bundled' : row.source === 'github' ? 'github' : 'upload';
  const checked = validateOsManifest(raw, { source, checkApi: false, resolved: true });
  if (!checked.ok) return null;
  return {
    id: String(row.id), name: String(row.name), version: String(row.version),
    description: String(row.description ?? ''), author: String(row.author ?? ''),
    source, sourceRef: row.source_ref ? String(row.source_ref) : null, sourceRepo: row.source_repo ? String(row.source_repo) : null,
    manifest: checked.value, files: parseFiles(row.files), protected: Number(row.protected) === 1,
    contentHash: row.content_hash ? String(row.content_hash) : null,
    installedAt: String(row.installed_at), updatedAt: String(row.updated_at),
  };
}

export async function listInstalledOsPackages(): Promise<InstalledOsPackage[]> {
  const r = await rqlite.query('SELECT * FROM os_packages ORDER BY name');
  return rowsToObjects(r).map(toInstalled).filter((p): p is InstalledOsPackage => p !== null);
}

export async function getInstalledOsPackage(id: string): Promise<InstalledOsPackage | null> {
  const r = await rqlite.query('SELECT * FROM os_packages WHERE id = ?', [id]);
  const row = rowsToObjects(r)[0];
  return row ? toInstalled(row) : null;
}

export interface PlatformServer { id: string; name: string }

/** The servers whose `platform` is this package id, in name order. */
export async function serversUsingPlatform(id: string): Promise<PlatformServer[]> {
  const r = await rqlite.query('SELECT id, name FROM servers WHERE platform = ? ORDER BY name', [id]);
  return rowsToObjects(r).map(row => ({ id: String(row.id), name: String(row.name) }));
}

/** The version the image ships for an id (the floor for uploads), or null for a third-party id. */
export function imageFloorVersion(id: string): string | null {
  try {
    return loadImageOsPackages().find(pkg => pkg.id === id)?.manifest.version ?? null;
  } catch {
    return null;
  }
}

export interface OsInstallOptions {
  manifest: OsManifest;
  files: Record<string, string>;
  source: OsPackageSource;
  sourceRef?: string | null;
  sourceRepo?: string | null;
  userId?: string | null;
  /** Allow replacing an installed package with an older or equal version (re-import, bundled refresh). Off by default. */
  allowSameOrOlder?: boolean;
}

export interface OsInstallResult {
  id: string;
  version: string;
  previousVersion: string | null;
  protected: boolean;
}

/** The floor a non-bundled upload must pass, or null when it may proceed. Pure. */
export function uploadFloorProblem(imageVersion: string | null, nextVersion: string, source: OsPackageSource): string | null {
  if (!imageVersion || source === 'bundled') return null;
  if (compareVersions(nextVersion, imageVersion) > 0) return null;
  return `This OS package is built in; an upload must have a version greater than the image's ${imageVersion}.`;
}

/** The refusal for removing a package servers still use, or null. Pure. */
export function inUseProblem(servers: readonly PlatformServer[]): string | null {
  if (!servers.length) return null;
  const names = servers.map(s => s.name).join(', ');
  return `${servers.length === 1 ? 'A server uses' : `${servers.length} servers use`} this OS package: ${names}. Reassign ${servers.length === 1 ? 'it' : 'them'} first, or force the removal (those hosts will show "Unknown platform").`;
}

/** Install a validated package, or upgrade the installed one. */
export async function installOsPackage(opts: OsInstallOptions): Promise<OsInstallResult> {
  const { manifest, files } = opts;
  const apiProblem = osApiLevelProblem(manifest.requires);
  if (apiProblem) throw new OsPackageError(apiProblem, 422, 'NEWER_BOSUN_REQUIRED');
  const checked = validateOsManifest(manifest, {
    source: opts.source,
    readFile: extendedFilesReader(files, manifest),
    resolveParent: (id) => loadOsPackages().find(p => p.id === id)?.manifest ?? null,
  });
  if (!checked.ok) throw new OsPackageError(checked.error, 400, 'INVALID_MANIFEST');

  const floorProblem = uploadFloorProblem(imageFloorVersion(manifest.id), manifest.version, opts.source);
  if (floorProblem) throw new OsPackageError(floorProblem, 409, 'VERSION_FLOOR');

  const existing = await getInstalledOsPackage(manifest.id);
  const previousVersion = existing?.version ?? null;
  if (existing && !opts.allowSameOrOlder && compareVersions(manifest.version, existing.version) <= 0) {
    throw new OsPackageError(`Version ${existing.version} is already installed (this is ${manifest.version})`, 409, 'NOT_NEWER');
  }
  const protectedFlag = !!existing?.protected || imageFloorVersion(manifest.id) !== null;

  const stmts: { sql: string; params?: unknown[] }[] = [];
  if (existing) {
    stmts.push(...osHistoryStatements(
      { id: existing.id, version: existing.version, manifest: existing.manifest, source: existing.source, sourceRef: existing.sourceRef },
      existing.files,
    ));
  }
  const manifestJson = JSON.stringify(checked.value);
  stmts.push({
    sql: `INSERT INTO os_packages (id, name, version, description, author, source, source_ref, source_repo, manifest, files, protected, installed_by, content_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET name = excluded.name, version = excluded.version, description = excluded.description,
            author = excluded.author, source = excluded.source, source_ref = excluded.source_ref, source_repo = excluded.source_repo,
            manifest = excluded.manifest, files = excluded.files, protected = excluded.protected,
            content_hash = excluded.content_hash, updated_at = CURRENT_TIMESTAMP`,
    params: [
      checked.value.id, checked.value.name, checked.value.version, '', '', opts.source, opts.sourceRef ?? null, opts.sourceRepo ?? null,
      manifestJson, JSON.stringify(files), protectedFlag ? 1 : 0, opts.userId ?? null, hashPackageContent(checked.value, files),
    ],
  });

  await rqlite.executeBatch(stmts as { sql: string; params?: never[] }[], { transaction: true });
  clearAdapterCache();
  await refreshOsPackagesNow().catch(() => undefined);
  return { id: checked.value.id, version: checked.value.version, previousVersion, protected: protectedFlag };
}

export interface OsRemoveResult {
  id: string;
  removed: true;
  servers: PlatformServer[];
}

/** Remove an installed package. Protected packages and packages servers use are refused (the latter unless forced). */
export async function removeOsPackage(id: string, opts: { force?: boolean } = {}): Promise<OsRemoveResult> {
  const found = await getInstalledOsPackage(id);
  if (!found) throw new OsPackageError('OS package not found', 404, 'NOT_FOUND');
  if (found.protected || imageFloorVersion(id) !== null) {
    throw new OsPackageError('This OS package is built in and cannot be removed', 409, 'PROTECTED');
  }
  const servers = await serversUsingPlatform(id);
  const inUse = inUseProblem(servers);
  if (inUse && !opts.force) throw new OsPackageError(inUse, 409, 'IN_USE');
  const stmts: { sql: string; params?: unknown[] }[] = [
    ...osHistoryStatements(
      { id: found.id, version: found.version, manifest: found.manifest, source: found.source, sourceRef: found.sourceRef },
      found.files,
    ),
    { sql: 'DELETE FROM os_packages WHERE id = ?', params: [id] },
  ];
  await rqlite.executeBatch(stmts as { sql: string; params?: never[] }[], { transaction: true });
  clearAdapterCache();
  await refreshOsPackagesNow().catch(() => undefined);
  return { id, removed: true, servers };
}
