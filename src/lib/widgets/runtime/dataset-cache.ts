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
  const r = await rqlite.query('SELECT data, collected_at FROM screen_dataset_cache WHERE cache_key = ?', [cacheKey]);
  if (!r.values?.length) return null;
  try {
    return { data: JSON.parse(String(r.values[0][0])), collectedAt: String(r.values[0][1]) };
  } catch {
    await rqlite.execute('DELETE FROM screen_dataset_cache WHERE cache_key = ?', [cacheKey]).catch(() => undefined);
    return null;
  }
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
