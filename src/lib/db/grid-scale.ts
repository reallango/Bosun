/**
 * Doubling the dashboard grid: stored grid units in the old 24-column scheme become fine units in the new 48-column
 * scheme. Pure, so the migration and a JSON backup import use exactly the same conversion.
 */

export const GRID_SCALE = 2;

const RECT_KEYS = ['x', 'y', 'w', 'h', 'minW', 'minH', 'maxW', 'maxH'] as const;
const WIDGET_NUMBER_KEYS = [
  'grid_x', 'grid_y', 'grid_w', 'grid_h',
  'grid_min_w', 'grid_min_h', 'grid_max_w', 'grid_max_h',
  'phone_height',
] as const;

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return undefined; }
}

function sameType(original: unknown, value: unknown): unknown {
  return typeof original === 'string' ? JSON.stringify(value) : value;
}

/** Double every coordinate/size field of one `{x,y,w,h,...}` rectangle. */
export function scaleGridRect(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const out = { ...(raw as Record<string, unknown>) };
  for (const key of RECT_KEYS) {
    if (typeof out[key] === 'number' && Number.isFinite(out[key])) out[key] = (out[key] as number) * GRID_SCALE;
  }
  return out;
}

/** Double every per-breakpoint rectangle in a `layouts` value (JSON text or object). */
export function scaleLayouts(raw: unknown): unknown {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
  const out = Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([bp, rect]) => [bp, scaleGridRect(rect)]));
  return sameType(raw, out);
}

/** Double every `{w,h}` in a `grid_min_sizes` value (JSON text or array). */
export function scaleMinSizes(raw: unknown): unknown {
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) return raw;
  const out = parsed.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const size = { ...(entry as Record<string, unknown>) };
    for (const key of ['w', 'h'] as const) {
      if (typeof size[key] === 'number' && Number.isFinite(size[key])) size[key] = (size[key] as number) * GRID_SCALE;
    }
    return size;
  });
  return sameType(raw, out);
}

/** A dashboard widget row with every stored grid unit doubled. */
export function scaleWidgetGridRow<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const key of WIDGET_NUMBER_KEYS) {
    if (typeof out[key] === 'number' && Number.isFinite(out[key])) out[key] = (out[key] as number) * GRID_SCALE;
  }
  if (out.layouts !== undefined) {
    const layouts = scaleLayouts(out.layouts);
    out.layouts = typeof layouts === 'string' ? layouts : JSON.stringify(layouts);
  }
  if (out.grid_min_sizes !== undefined) {
    const minSizes = scaleMinSizes(out.grid_min_sizes);
    out.grid_min_sizes = typeof minSizes === 'string' ? minSizes : JSON.stringify(minSizes);
  }
  return out as T;
}


/** UPDATE statements for the dashboard widget rows of a migration or import. */
export function widgetGridUpdateStatements(
  columns: readonly string[],
  rows: readonly Record<string, unknown>[],
): { sql: string; params: unknown[] }[] {
  const out: { sql: string; params: unknown[] }[] = [];
  for (const row of rows) {
    if (typeof row.id !== 'string') continue;
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const key of WIDGET_NUMBER_KEYS) {
      if (!columns.includes(key) || typeof row[key] !== 'number' || !Number.isFinite(row[key])) continue;
      sets.push(`${key} = ?`);
      params.push((row[key] as number) * GRID_SCALE);
    }
    for (const key of ['layouts', 'grid_min_sizes'] as const) {
      if (!columns.includes(key) || row[key] === undefined || row[key] === null) continue;
      const next = key === 'layouts' ? scaleLayouts(row[key]) : scaleMinSizes(row[key]);
      if (JSON.stringify(next) === JSON.stringify(row[key])) continue;
      sets.push(`${key} = ?`);
      params.push(next);
    }
    if (sets.length) out.push({ sql: `UPDATE widgets SET ${sets.join(', ')} WHERE id = ?`, params: [...params, row.id] });
  }
  return out;
}
