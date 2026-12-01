import { invalidateStoredDatasets, invalidateStoredServerDatasets } from './dataset-cache';
import { invalidateDatasetCache, invalidateServerDatasetCache } from './dataset-memory-cache';
import { rqlite } from '@/lib/db/rqlite-client';

/**
 * After an action that changes what a dataset would report, drop both its live result and the stored copy a screen shows
 * before the next run, so the next refresh checks again instead of waiting for `cacheSec`.
 */
export async function invalidateActionDatasets(
  serverId: string, widgetType: string, action: { id: string; invalidates?: readonly string[] },
): Promise<void> {
  const ids = action.invalidates ?? [];
  if (!ids.length) return;
  invalidateDatasetCache(serverId, widgetType, ids);
  await invalidateStoredDatasets(serverId, widgetType, ids)
    .catch(err => console.warn(`Could not drop the stored results after ${action.id}:`, err));
}

/**
 * A reboot makes every package collector's answer for that host stale. Drop the stored `pkg:` sections (data and
 * state), every screen dataset and the live results, so the first poll after the host answers runs the checks again
 * instead of reusing `cacheSec` data from before the restart.
 */
export async function invalidateServerPackageData(serverId: string): Promise<void> {
  invalidateServerDatasetCache(serverId);
  await Promise.all([
    invalidateStoredServerDatasets(serverId),
    rqlite.execute("DELETE FROM host_snapshots WHERE server_id = ? AND section LIKE 'pkg:%'", [serverId]),
  ]).catch(err => console.warn(`Could not drop the package data after a restart of ${serverId}:`, err));
}
