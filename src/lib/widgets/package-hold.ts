/**
 * Packages that a Bosun rollback put back to an older version on purpose.
 *
 * The bundled seed must not upgrade those packages again while the cluster still runs the build the rollback came
 * from (including the moment right after the restore, before the nodes are replaced, when the newer build is still
 * the only one running). A hold names the version that was restored and the widget API level at which it was taken
 * (the newer build); the seed skips the package until every node is above that level. Starting a new rollout clears
 * the holds, so rolling forward installs the newest bundled versions again.
 */
import { getConfig, setConfig } from '@/lib/db/migrations';

const HOLDS_KEY = 'widgets.package_holds';

export interface PackageHold {
  /** The version the package was put back to. */
  version: string;
  /** The widget API level at which the hold was taken (null when it could not be determined). */
  apiLevel: number | null;
}

/**
 * Does a hold still apply at this cluster minimum? A hold applies while the lowest voter level is at or below the
 * level it was taken at, and while the minimum is unknown (a node may be behind). Pure.
 */
export function packageHoldApplies(hold: PackageHold | null | undefined, minimum: number | null): boolean {
  if (!hold) return false;
  if (hold.apiLevel === null) return true;
  return minimum === null || minimum <= hold.apiLevel;
}

export async function readPackageHolds(): Promise<Record<string, PackageHold>> {
  try {
    const raw = JSON.parse((await getConfig(HOLDS_KEY)) || '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, PackageHold> = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      const v = value as { version?: unknown; apiLevel?: unknown };
      if (typeof v?.version === 'string') {
        out[id] = { version: v.version, apiLevel: typeof v.apiLevel === 'number' && Number.isFinite(v.apiLevel) ? v.apiLevel : null };
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function writePackageHolds(holds: Record<string, PackageHold>): Promise<void> {
  await setConfig(HOLDS_KEY, JSON.stringify(holds));
}

/** Add or replace holds, keeping the others. */
export async function setPackageHolds(add: Record<string, PackageHold>): Promise<void> {
  const holds = await readPackageHolds();
  await writePackageHolds({ ...holds, ...add });
}

/** A new rollout starts: the packages it installs are the newest again. */
export async function clearPackageHolds(): Promise<void> {
  await writePackageHolds({});
}
