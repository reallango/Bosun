/**
 * The in-process cache of live screen dataset results, keyed by server, widget type, dataset and arguments. Kept apart
 * from the runner so an action can drop the results it made stale, and so the rules are easy to test. Pure (no I/O).
 */
export interface CachedDataset { at: number; value: unknown }

const MAX_DATASET_CACHE = 200;
const cache = new Map<string, CachedDataset>();

export const getCachedDataset = (key: string): CachedDataset | undefined => cache.get(key);

export function putCachedDataset(key: string, value: unknown, at: number): void {
  if (cache.size >= MAX_DATASET_CACHE) cache.delete(cache.keys().next().value as string);
  cache.set(key, { at, value });
}

/** Drop every argument variant of these datasets for one server and widget type. */
export function invalidateDatasetCache(serverId: string, widgetType: string, datasetIds: readonly string[]): void {
  if (!datasetIds.length) return;
  const prefixes = datasetIds.map(id => `${serverId}|${widgetType}|${id}|`);
  for (const key of Array.from(cache.keys())) if (prefixes.some(prefix => key.startsWith(prefix))) cache.delete(key);
}

/** Drop every dataset of one server, across widget types (a reboot makes all of them stale). */
export function invalidateServerDatasetCache(serverId: string): void {
  const prefix = `${serverId}|`;
  for (const key of Array.from(cache.keys())) if (key.startsWith(prefix)) cache.delete(key);
}

/** Drop every dataset of one widget type, for some servers or for every server (`null`). */
export function invalidateAllDatasetCache(widgetType: string, serverIds: readonly string[] | null): void {
  for (const key of Array.from(cache.keys())) {
    const [serverId, type] = key.split('|');
    if (type === widgetType && (serverIds === null || serverIds.includes(serverId))) cache.delete(key);
  }
}
