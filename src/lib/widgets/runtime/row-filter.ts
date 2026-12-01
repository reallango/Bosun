/** The search box of a table or list: a case-insensitive substring of any of its `fields`. Pure. */
import { getPath } from './spec';

export function matchesQuery(row: unknown, query: string, fields: readonly string[] | undefined): boolean {
  const q = query.trim().toLowerCase();
  if (!q || !fields?.length) return true;
  return fields.some(field => String(getPath(row, field) ?? '').toLowerCase().includes(q));
}
