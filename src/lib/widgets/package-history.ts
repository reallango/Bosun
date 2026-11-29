/**
 * The versions a widget package replaced, so a Bosun rollback can put the packages back to the versions that were
 * installed before the update (see lib/update/rollout.ts).
 *
 * Every install that replaces an installed package writes the replaced manifest and files to
 * `widget_package_history` in the same transaction, then keeps only the newest `HISTORY_KEEP` rows for that package.
 * Restoring goes through `installPackage` (validation, permissions, widget types, credential kinds), so a saved copy
 * is validated again on the way back.
 */
import crypto from 'crypto';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { manifestToJson, validateManifest, type PackageFiles, type PackageManifest } from '@/lib/widgets/package-manifest';
import { reservedPackageNames } from '@/lib/widgets/system-packages';

export type PackageSource = 'github' | 'upload' | 'bundled';

/** How many replaced versions are kept per package. */
export const HISTORY_KEEP = 3;

/** The parts of an installed package a history row records. */
export interface ReplacedPackage {
  id: string;
  version: string;
  manifest: PackageManifest;
  source: PackageSource;
  sourceRef: string | null;
  /** The GitHub repository a github package came from. */
  sourceRepo?: string | null;
}

export interface SavedPackageVersion {
  version: string;
  manifest: PackageManifest;
  files: PackageFiles;
  source: PackageSource;
  sourceRef: string | null;
  sourceRepo?: string | null;
}

/**
 * The statements that save the package being replaced and prune older copies. Pure so the install path and its test
 * share them. A saved copy of the same version is replaced, not added to: re-installing one version (the bundled seed
 * refreshes a changed manifest without a version bump) must not push the real previous versions out. The prune then
 * keeps the newest `HISTORY_KEEP` rows, which are `HISTORY_KEEP` different versions; `rowid` breaks a same-second tie.
 */
export function historyStatements(previous: ReplacedPackage, files: PackageFiles): { sql: string; params: unknown[] }[] {
  const manifest = JSON.stringify(manifestToJson(previous.manifest));
  return [
    {
      sql: 'DELETE FROM widget_package_history WHERE package_id = ? AND version = ?',
      params: [previous.id, previous.version],
    },
    {
      sql: `INSERT INTO widget_package_history (id, package_id, version, manifest, files, source, source_ref, source_repo)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [crypto.randomUUID(), previous.id, previous.version, manifest, JSON.stringify(files), previous.source, previous.sourceRef ?? null, previous.sourceRepo ?? null],
    },
    {
      sql: `DELETE FROM widget_package_history
            WHERE package_id = ? AND id NOT IN (
              SELECT id FROM widget_package_history WHERE package_id = ?
              ORDER BY replaced_at DESC, rowid DESC LIMIT ${HISTORY_KEEP}
            )`,
      params: [previous.id, previous.id],
    },
  ];
}

/** A stored history row, validated the same way an installed package is (`toInstalled` in package-store). */
export function parseHistoryRow(row: Record<string, unknown>): SavedPackageVersion | null {
  let raw: unknown;
  try { raw = JSON.parse(String(row.manifest)); } catch { return null; }
  const { types, ids } = reservedPackageNames();
  const v = validateManifest(raw, { reservedTypes: types, reservedIds: ids });
  if (!v.ok) return null;
  let files: PackageFiles = {};
  try { files = JSON.parse(String(row.files || '{}')); } catch { files = {}; }
  const source: PackageSource = row.source === 'github' ? 'github' : row.source === 'bundled' ? 'bundled' : 'upload';
  return {
    version: String(row.version), manifest: v.value, files, source,
    sourceRef: row.source_ref ? String(row.source_ref) : null,
    sourceRepo: row.source_repo ? String(row.source_repo) : null,
  };
}

/** The saved copy of one version of a package, or null when it was never kept. */
export async function getPackageHistoryVersion(packageId: string, version: string): Promise<SavedPackageVersion | null> {
  const r = await rqlite.query(
    'SELECT * FROM widget_package_history WHERE package_id = ? AND version = ? ORDER BY replaced_at DESC, rowid DESC LIMIT 1',
    [packageId, version]);
  const row = rowsToObjects(r)[0];
  return row ? parseHistoryRow(row) : null;
}

/** package id -> the versions saved for it. One query, for the rollback preview. */
export async function savedHistoryVersions(): Promise<Map<string, Set<string>>> {
  const r = await rqlite.query('SELECT package_id, version FROM widget_package_history');
  const out = new Map<string, Set<string>>();
  for (const row of rowsToObjects(r)) {
    const id = String(row.package_id);
    const set = out.get(id) ?? new Set<string>();
    set.add(String(row.version));
    out.set(id, set);
  }
  return out;
}
