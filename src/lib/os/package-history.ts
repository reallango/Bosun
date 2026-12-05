/**
 * The versions an OS package replaced, so a Bosun rollback can put the packages back to the versions that were
 * installed before the update.
 *
 * Every install or remove that replaces an installed package writes the replaced manifest and files to
 * `os_package_history` in the same transaction, then keeps only the newest `OS_HISTORY_KEEP` rows for that package.
 */
import crypto from 'crypto';

export type OsPackageSource = 'github' | 'upload' | 'bundled';

/** How many replaced versions are kept per package. */
export const OS_HISTORY_KEEP = 3;

/** The parts of an installed package a history row records. */
export interface ReplacedOsPackage {
  id: string;
  version: string;
  manifest: unknown;
  source: OsPackageSource;
  sourceRef: string | null;
}

/**
 * The statements that save the package being replaced and prune older copies. Pure so the install and remove paths
 * share them. A saved copy of the same version is replaced, not added to, and the prune keeps the newest
 * `OS_HISTORY_KEEP` rows (`rowid` breaks a same-second tie).
 */
export function osHistoryStatements(
  previous: ReplacedOsPackage,
  files: Record<string, string>,
): { sql: string; params: unknown[] }[] {
  const manifest = JSON.stringify(previous.manifest);
  return [
    {
      sql: 'DELETE FROM os_package_history WHERE package_id = ? AND version = ?',
      params: [previous.id, previous.version],
    },
    {
      sql: `INSERT INTO os_package_history (id, package_id, version, manifest, files, source, source_ref)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [crypto.randomUUID(), previous.id, previous.version, manifest, JSON.stringify(files), previous.source, previous.sourceRef ?? null],
    },
    {
      sql: `DELETE FROM os_package_history
            WHERE package_id = ? AND id NOT IN (
              SELECT id FROM os_package_history WHERE package_id = ?
              ORDER BY replaced_at DESC, rowid DESC LIMIT ${OS_HISTORY_KEEP}
            )`,
      params: [previous.id, previous.id],
    },
  ];
}
