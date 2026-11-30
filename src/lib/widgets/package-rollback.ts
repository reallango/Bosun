/**
 * Rolling widget packages back together with Bosun.
 *
 * A Bosun rollback moves every node to the previous image. A package the newer build installed may need a higher
 * widget API level than the older build has, so it stops working there. The person starting the rollback chooses
 * whether the packages go back too: `none` (the default), `all` (every package to the version it had when the update
 * started), or a list of package ids (the incompatible ones, or any the person picked).
 *
 * The package versions to go back to come from the rollout record being undone (its snapshot of the installed
 * packages), and the files from `widget_package_history`. A restore uses the normal install path, so it is validated
 * again and keeps widget instances and their settings. A package with no saved copy is reported and skipped.
 */
import { logAudit } from '@/lib/audit/logger';
import { requiredApiLevel } from '@/lib/widgets/api-level';
import { getPackageHistoryVersion, savedHistoryVersions, type PackageSource } from '@/lib/widgets/package-history';
import { installPackage, listInstalledPackages, type InstalledPackage } from '@/lib/widgets/package-store';
import { setPackageHolds, type PackageHold } from '@/lib/widgets/package-hold';

export type PackageChoice = 'none' | 'all' | string[];

/** One package as it was installed when a rollout started. */
export interface PackageSnapshotEntry { id: string; version: string; source: PackageSource }

/** One package in the rollback preview. */
export interface PackageRollbackItem {
  id: string;
  name: string;
  installedVersion: string;
  /** The widget API level this installed version needs. */
  requiredApi: number;
  /** The version the package had when the update started (null when it was not installed then). */
  previousVersion: string | null;
  /** The installed version needs a higher level than the build the cluster goes back to. */
  incompatible: boolean;
  /** A saved copy of `previousVersion` exists, so the package can be put back. */
  canRestore: boolean;
  /** Why the package cannot be put back (null when it can). */
  reason: string | null;
}

export interface PackageRollbackResult {
  id: string;
  name: string;
  /** The version installed when the rollback started. */
  from: string | null;
  /** The version it was put back to. */
  to: string | null;
  ok: boolean;
  reason: string | null;
}

export interface PackageRollbackOutcome {
  choice: PackageChoice;
  /** The widget API level of the build the cluster goes back to (null when it could not be determined). */
  targetApiLevel: number | null;
  restored: PackageRollbackResult[];
  skipped: PackageRollbackResult[];
  /** Packages that need a higher level than the target build. */
  incompatible: PackageRollbackItem[];
}

/** `packages` from a rollback request: 'none', 'all', or a list of package ids. Pure. */
export function parsePackageChoice(value: unknown): PackageChoice | null {
  if (value === undefined || value === null) return 'none';
  if (value === 'none' || value === 'all') return value;
  if (Array.isArray(value) && value.every(v => typeof v === 'string' && v.length > 0 && v.length <= 64)) {
    return Array.from(new Set(value as string[]));
  }
  return null;
}

/** Every installed package, as the snapshot a rollout records. */
export async function snapshotPackages(): Promise<PackageSnapshotEntry[]> {
  return (await listInstalledPackages()).map(p => ({ id: p.id, version: p.version, source: p.source }));
}

/**
 * What a rollback would do with each installed package. Pure apart from reading which versions have a saved copy.
 * `targetApiLevel` null means the older build's level is unknown, so nothing is called incompatible.
 */
export async function packageRollbackPreview(
  installed: InstalledPackage[],
  snapshot: PackageSnapshotEntry[],
  targetApiLevel: number | null,
): Promise<PackageRollbackItem[]> {
  const saved = await savedHistoryVersions();
  const before = new Map(snapshot.map(s => [s.id, s]));
  return installed.map(p => {
    const previous = before.get(p.id) ?? null;
    const requiredApi = requiredApiLevel(p.manifest.requires);
    const incompatible = targetApiLevel !== null && requiredApi > targetApiLevel;
    let canRestore = false;
    let reason: string | null = null;
    if (!previous) reason = 'not installed when the update started';
    else if (previous.version === p.version) reason = 'already at the version it had before the update';
    else if (!saved.get(p.id)?.has(previous.version)) reason = 'cannot roll back (no saved copy)';
    else canRestore = true;
    return {
      id: p.id, name: p.name, installedVersion: p.version, requiredApi,
      previousVersion: previous?.version ?? null, incompatible, canRestore, reason,
    };
  });
}

/** The packages a choice selects, and those it asks for that cannot be put back. Pure. */
export function selectPackages(
  choice: PackageChoice, items: PackageRollbackItem[],
): { selected: PackageRollbackItem[]; skipped: PackageRollbackItem[] } {
  if (choice === 'none') return { selected: [], skipped: [] };
  if (choice === 'all') {
    // A package already at its snapshot version needs nothing; only report the ones that should change but cannot.
    return {
      selected: items.filter(i => i.canRestore),
      skipped: items.filter(i => i.previousVersion !== null && i.previousVersion !== i.installedVersion && !i.canRestore),
    };
  }
  const wanted = new Set(choice);
  const selected: PackageRollbackItem[] = [];
  const skipped: PackageRollbackItem[] = [];
  for (const id of Array.from(wanted)) {
    const item = items.find(i => i.id === id);
    if (!item) {
      skipped.push({ id, name: id, installedVersion: '', requiredApi: 0, previousVersion: null, incompatible: false, canRestore: false, reason: 'not installed' });
    } else if (item.canRestore) selected.push(item);
    else skipped.push(item);
  }
  return { selected, skipped };
}

const toResult = (item: PackageRollbackItem, ok: boolean, reason: string | null): PackageRollbackResult => ({
  id: item.id, name: item.name, from: item.installedVersion || null, to: item.previousVersion, ok, reason,
});

/**
 * Put the chosen packages back through the normal install path. Never throws for a single package: a package that
 * cannot be put back is reported in `skipped`. Restored packages are held so the bundled seed does not upgrade them
 * again while the cluster still runs the older build.
 */
export async function rollbackPackages(opts: {
  installed: InstalledPackage[];
  snapshot: PackageSnapshotEntry[];
  choice: PackageChoice;
  targetApiLevel: number | null;
  /** The widget API level at which the hold is taken (the newer build); defaults to the target level. */
  holdApiLevel?: number | null;
  userId?: string | null;
  ip?: string;
}): Promise<PackageRollbackOutcome> {
  const { installed, snapshot, choice, targetApiLevel, userId, ip } = opts;
  const holdApiLevel = opts.holdApiLevel === undefined ? targetApiLevel : opts.holdApiLevel;
  const preview = await packageRollbackPreview(installed, snapshot, targetApiLevel);
  const { selected, skipped } = selectPackages(choice, preview);
  const restored: PackageRollbackResult[] = [];
  const failed: PackageRollbackResult[] = skipped.map(item => toResult(item, false, item.reason));
  const holds: Record<string, PackageHold> = {};

  for (const item of selected) {
    const version = item.previousVersion;
    if (!version) continue;
    const saved = await getPackageHistoryVersion(item.id, version).catch(() => null);
    if (!saved) {
      const reason = 'cannot roll back (no saved copy)';
      failed.push(toResult(item, false, reason));
      await audit(userId, ip, item.id, item.installedVersion, version, false, reason);
      continue;
    }
    try {
      await installPackage({
        manifest: saved.manifest, files: saved.files, source: saved.source, sourceRef: saved.sourceRef, sourceRepo: saved.sourceRepo,
        allowSameOrOlder: true, userId: userId ?? null,
      });
      restored.push(toResult(item, true, null));
      holds[item.id] = { version, apiLevel: holdApiLevel };
      await audit(userId, ip, item.id, item.installedVersion, version, true, null);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failed.push(toResult(item, false, reason));
      await audit(userId, ip, item.id, item.installedVersion, version, false, reason);
    }
  }

  if (Object.keys(holds).length) await setPackageHolds(holds).catch(() => undefined);
  return { choice, targetApiLevel, restored, skipped: failed, incompatible: preview.filter(i => i.incompatible) };
}

async function audit(
  userId: string | null | undefined, ip: string | undefined, id: string,
  from: string | null, to: string | null, ok: boolean, reason: string | null,
): Promise<void> {
  await logAudit({
    userId: userId ?? undefined, action: 'bosun.package_rollback', category: 'update', status: ok ? 'success' : 'failure', ipAddress: ip,
    details: JSON.stringify({ package: id, from, to, ...(reason ? { reason } : {}) }).slice(0, 900),
  }).catch(() => undefined);
}

/** A one-line summary for the bell. Pure. */
export function describePackageRollback(outcome: PackageRollbackOutcome | null | undefined): string | null {
  if (!outcome) return null;
  const parts: string[] = [];
  if (outcome.restored.length) {
    parts.push(`rolled back ${outcome.restored.map(r => `${r.name || r.id} ${r.from ?? '?'} → ${r.to ?? '?'}`).join(', ')}`);
  }
  if (outcome.skipped.length) {
    parts.push(`skipped ${outcome.skipped.map(r => `${r.name || r.id}${r.reason ? ` (${r.reason})` : ''}`).join(', ')}`);
  }
  if (!parts.length) {
    if (outcome.choice === 'none') {
      const warn = outcome.incompatible.length
        ? ` ${outcome.incompatible.length} installed package${outcome.incompatible.length === 1 ? '' : 's'} need${outcome.incompatible.length === 1 ? 's' : ''} a newer widget API level than the target build.`
        : '';
      return `Widget packages were not rolled back.${warn}`;
    }
    return 'No widget packages needed to be rolled back.';
  }
  return `Widget packages: ${parts.join('; ')}.`;
}
