/**
 * Install the bundled OS packages (the Linux and Windows copies in the image) into `os_packages` and upgrade the
 * ones the image ships a newer version of. Runs after the migrations, and again when a rolling update finishes or
 * the leader's timer fires, so a deferred upgrade lands once every node can run it.
 *
 * The image copy is always in force as the loader's fallback, so deferring or failing a write never stops a host
 * from being polled. A package an admin uploaded at a higher version is never downgraded.
 */
import { compareVersions, loadImageOsPackages, readOsPackageFiles, type ImageOsPackage } from './loader';
import { getInstalledOsPackage, installOsPackage, type InstalledOsPackage } from './package-store';
import { osClusterState } from './cluster-level';
import { OS_API_LEVEL } from './api-level';
import { rqlite } from '@/lib/db/rqlite-client';

export interface OsSeedInstalled { source: 'github' | 'upload' | 'bundled'; version: string }
export type OsSeedAction = 'install' | 'upgrade' | 'skip' | 'defer';

/** What the cluster can run: the lowest voter OS API level (unknown counts as 0), and the level the version needs. */
export interface OsSeedCluster { minimum: number | null; requiresApi: number }

/**
 * What the seed does with one image package. Pure: a newer image version installs or upgrades, the same or an
 * older one is skipped (never downgrade, and an admin upload that is higher is left alone). A version that needs an
 * OS API level above the cluster minimum is deferred; the image copy stays in force meanwhile.
 */
export function seedDecision(
  imageVersion: string,
  installed: OsSeedInstalled | null,
  cluster: OsSeedCluster = { minimum: OS_API_LEVEL, requiresApi: 1 },
): OsSeedAction {
  // An admin upload is never touched: the floor rule already makes it at least the image version.
  if (installed && installed.source !== 'bundled') return 'skip';
  const action: OsSeedAction = !installed
    ? 'install'
    : compareVersions(imageVersion, installed.version) > 0
      ? 'upgrade'
      : 'skip';
  if (action === 'skip') return 'skip';
  const minimum = cluster.minimum === null ? 0 : cluster.minimum;
  return cluster.requiresApi <= minimum ? action : 'defer';
}

/**
 * Does the installed copy differ from the one this image ships, at the same version? A database seeded by an
 * earlier build can carry the old manifest (or scripts) because the version did not change; the version comparison
 * alone would keep it forever, and it then fails validation and falls back to the image copy with a warning. The
 * loader hashes the normalized manifest and every file, and `os_packages.content_hash` stores the same hash, so the
 * two are directly comparable. A zip upload is the admin's and is never touched.
 */
export function seedContentChanged(
  image: ImageOsPackage,
  installed: Pick<InstalledOsPackage, 'source' | 'version' | 'contentHash'> | null,
): boolean {
  if (!installed || installed.source !== 'bundled') return false;
  if (compareVersions(image.manifest.version, installed.version) !== 0) return false;
  return image.contentHash !== installed.contentHash;
}

const g = globalThis as unknown as {
  __bosunOsSeedDeferred?: Map<string, string>;
  __bosunOsSeedRunning?: Promise<void>;
  __bosunOsSeedRetryTimer?: NodeJS.Timeout;
  __bosunOsSeedRetryFirst?: NodeJS.Timeout;
};

/** Log a deferral once per package and reason: the retry runs every few minutes and would otherwise repeat it. */
function logDeferred(id: string, version: string, requiresApi: number, minimum: number | null): void {
  const detail = `${version}: needs OS API ${requiresApi}, cluster minimum is ${minimum ?? 'unknown'}`;
  const seen = g.__bosunOsSeedDeferred ?? (g.__bosunOsSeedDeferred = new Map());
  if (seen.get(id) === detail) return;
  seen.set(id, detail);
  console.log(`[os] deferred ${id} ${detail}`);
}

const forgetDeferred = (id: string) => { g.__bosunOsSeedDeferred?.delete(id); };

/** One seed run at a time: the startup seed and a retry must not install in parallel. */
export function seedBundledOsPackages(): Promise<void> {
  if (g.__bosunOsSeedRunning) return g.__bosunOsSeedRunning;
  g.__bosunOsSeedRunning = seedOnce().finally(() => { g.__bosunOsSeedRunning = undefined; });
  return g.__bosunOsSeedRunning;
}

async function seedOnce(): Promise<void> {
  try {
    const { minimum } = await osClusterState();
    for (const pkg of loadImageOsPackages()) {
      try {
        const requiresApi = pkg.manifest.requires?.api ?? 1;
        const have = await getInstalledOsPackage(pkg.id);
        const action = seedDecision(pkg.manifest.version, have ? { source: have.source, version: have.version } : null, { minimum, requiresApi });
        if (action === 'defer') { logDeferred(pkg.id, pkg.manifest.version, requiresApi, minimum); continue; }
        forgetDeferred(pkg.id);
        if (action === 'skip') {
          if (!seedContentChanged(pkg, have)) continue;
          await installOsPackage({
            manifest: pkg.manifest, files: readOsPackageFiles(pkg), source: 'bundled', allowSameOrOlder: true,
          });
          console.log(`[os] refreshed bundled package ${pkg.id} ${pkg.manifest.version}: the installed copy had different content`);
          continue;
        }
        await installOsPackage({
          manifest: pkg.manifest, files: readOsPackageFiles(pkg), source: 'bundled', allowSameOrOlder: true,
        });
        console.log(`[os] ${action === 'upgrade' ? 'upgraded' : 'installed'} bundled package ${pkg.id} ${pkg.manifest.version}`);
      } catch (err) {
        console.warn(`[os] could not install bundled package ${pkg.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
  } catch (err) {
    console.warn(`[os] bundled packages: ${err instanceof Error ? err.message : err}`);
  }
}

/** Try the deferred bundled upgrades again. Never throws. */
export async function retryDeferredOsPackages(): Promise<void> {
  try { await seedBundledOsPackages(); } catch { /* seedBundledOsPackages never throws */ }
}

const RETRY_EVERY_MS = 5 * 60 * 1000;

/** Retry deferred bundled upgrades every few minutes on the leader (one node writes; the rest read the change). */
export function startOsSeedRetry(): void {
  if (g.__bosunOsSeedRetryTimer || process.env.BOSUN_OS_SEED_RETRY === '0') return;
  const tick = async () => {
    try {
      const status = await rqlite.getStatus() as { store?: { raft?: { state?: string } } } | null;
      if (status?.store?.raft?.state !== 'Leader') return;
      await seedBundledOsPackages();
    } catch (err) {
      console.warn('[os] deferred package retry failed:', err instanceof Error ? err.message : err);
    }
  };
  // Soon after boot (a cold start can leave a peer's level unknown until it answers), then every few minutes.
  g.__bosunOsSeedRetryFirst = setTimeout(() => { void tick(); }, 60_000);
  g.__bosunOsSeedRetryFirst.unref?.();
  g.__bosunOsSeedRetryTimer = setInterval(() => { void tick(); }, RETRY_EVERY_MS);
  g.__bosunOsSeedRetryTimer.unref?.();
}
