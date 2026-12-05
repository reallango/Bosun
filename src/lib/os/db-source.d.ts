/** Types for the database source of installed OS packages (src/lib/os/db-source.js). */
export const INSTALLED_SQL: string;
export const REFRESH_EVERY_MS: number;
export function refreshInstalledFromDb(
  queryFn: (sql: string) => Promise<Array<Record<string, unknown>>>,
): Promise<{ ok: boolean; count?: number; error?: string }>;
export function startInstalledRefresh(
  queryFn: (sql: string) => Promise<Array<Record<string, unknown>>>,
  intervalMs?: number,
): () => void;
