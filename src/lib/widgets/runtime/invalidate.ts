import { invalidateStoredDatasets } from './dataset-cache';
import { invalidateDatasetCache } from './dataset-memory-cache';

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
