/**
 * The web process's link between `os_packages` and the CommonJS loader.
 *
 * The poller and ws-server inject their own rqlite query wrappers; the web process uses the TypeScript client.
 * Refreshing replaces the loader's installed source, so the next `getAdapter`/`listAdapters` call sees the change.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { refreshInstalledFromDb, startInstalledRefresh } from './db-source';

const queryFn = async (sql: string): Promise<Array<Record<string, unknown>>> =>
  rowsToObjects(await rqlite.query(sql));

/** Refresh the installed OS packages now (after an install or remove). */
export async function refreshOsPackagesNow(): Promise<{ ok: boolean; count?: number; error?: string }> {
  return refreshInstalledFromDb(queryFn);
}

/** Refresh once at process start, then every 30 s. Returns a stop function. */
export function startOsPackageRefresh(): () => void {
  return startInstalledRefresh(queryFn);
}
