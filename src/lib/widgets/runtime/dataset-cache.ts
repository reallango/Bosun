/**
 * The last successful result of a screen dataset, kept per server, widget type, dataset and arguments. A screen shows
 * it at once (with the time it was collected) and then replaces it with a fresh run, so opening a manage screen does
 * not wait for SSH. Results are stored sealed (secret values become placeholders) and before any per-person row
 * filtering; readers apply the same permission and row checks as a live load.
 */
import crypto from 'crypto';
import { rqlite } from '@/lib/db/rqlite-client';

export interface StoredDatasetResult { data: unknown; collectedAt: string }

export interface StoreDatasetInput {
  serverId: string;
  widgetType: string;
  datasetId: string;
  args: Record<string, unknown>;
  data: unknown;
  collectedAt: string;
}

/** JSON with object keys in a stable order, so the same arguments always name the same row. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(k => [k, stable((value as Record<string, unknown>)[k])]));
  }
  return value;
}

export function datasetCacheKey(serverId: string, widgetType: string, datasetId: string, args: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify([serverId, widgetType, datasetId, stable(args)])).digest('hex');
}

export async function readStoredDataset(cacheKey: string): Promise<StoredDatasetResult | null> {
  // A local read: stored results are display data, so the cheapest correct level (no leader round trip) wins.
  const r = await rqlite.query('SELECT data, collected_at FROM screen_dataset_cache WHERE cache_key = ?', [cacheKey], { level: 'none' });
  if (!r.values?.length) return null;
  try {
    return { data: JSON.parse(String(r.values[0][0])), collectedAt: String(r.values[0][1]) };
  } catch {
    await rqlite.execute('DELETE FROM screen_dataset_cache WHERE cache_key = ?', [cacheKey]).catch(() => undefined);
    return null;
  }
}

/** The stored results for several keys in one query (a screen shows all of its datasets at once). */
export async function readStoredDatasets(cacheKeys: string[]): Promise<Map<string, StoredDatasetResult>> {
  const out = new Map<string, StoredDatasetResult>();
  if (!cacheKeys.length) return out;
  const r = await rqlite.query(
    `SELECT cache_key, data, collected_at FROM screen_dataset_cache WHERE cache_key IN (${cacheKeys.map(() => '?').join(',')})`,
    cacheKeys,
    { level: 'none' },
  );
  for (const row of r.values ?? []) {
    try {
      out.set(String(row[0]), { data: JSON.parse(String(row[1])), collectedAt: String(row[2]) });
    } catch {
      await rqlite.execute('DELETE FROM screen_dataset_cache WHERE cache_key = ?', [String(row[0])]).catch(() => undefined);
    }
  }
  return out;
}

export async function storeDataset(input: StoreDatasetInput): Promise<void> {
  const key = datasetCacheKey(input.serverId, input.widgetType, input.datasetId, input.args);
  await rqlite.execute(
    `INSERT INTO screen_dataset_cache (cache_key, server_id, widget_type, dataset_id, args, data, collected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(cache_key) DO UPDATE SET data = excluded.data, collected_at = excluded.collected_at, updated_at = CURRENT_TIMESTAMP`,
    [key, input.serverId, input.widgetType, input.datasetId, JSON.stringify(stable(input.args)), JSON.stringify(input.data), input.collectedAt],
  );
}

/** Drop the stored results of these datasets (every argument variant) for one server and widget type. */
export async function invalidateStoredDatasets(serverId: string, widgetType: string, datasetIds: readonly string[]): Promise<void> {
  if (!datasetIds.length) return;
  await rqlite.execute(
    `DELETE FROM screen_dataset_cache WHERE server_id = ? AND widget_type = ? AND dataset_id IN (${datasetIds.map(() => '?').join(',')})`,
    [serverId, widgetType, ...datasetIds],
  );
}

/** Drop every stored dataset of one server, across widget types (a reboot makes all of them stale). */
export async function invalidateStoredServerDatasets(serverId: string): Promise<void> {
  await rqlite.execute('DELETE FROM screen_dataset_cache WHERE server_id = ?', [serverId]);
}
