import { lookMinSizes, type LooksSpec } from '@/lib/widgets/runtime/looks';
import { loosest, nearestAllowed, readMinSizes, type MinSize } from '@/lib/widgets/min-sizes';

/**
 * A widget instance stores the minimum footprints of its package when it is added. A package upgrade can make those
 * footprints different, but the copy on the instance would keep the old floors. These helpers adopt the package's
 * options for the instance's look whenever they change, looser or stricter: a stricter floor exists because the old
 * one let the widget break. The instance's current size is never touched here, so nothing on a dashboard moves; a
 * widget below its new floor keeps its size until it is next resized, when the grid snaps it to an allowed shape.
 */
export type { MinSize };

export interface MinSizeRow {
  id: string;
  widget_type: string;
  grid_min_w: number;
  grid_min_h: number;
  /** The option list stored with the instance; null on rows written before min_sizes existed. */
  grid_min_sizes?: string | null;
  /** The instance's settings, as JSON; its `look` may ask for a floor of its own. */
  config?: string | null;
}

/** A `custom_widgets.min_size` value; the installer's 4x4 is the fallback, like the column itself. */
export function parseMinSize(raw: unknown): MinSize {
  try {
    const value = JSON.parse(String(raw ?? ''));
    if (value && Number.isFinite(value.w) && Number.isFinite(value.h)) {
      return { w: Math.round(value.w), h: Math.round(value.h) };
    }
  } catch {
    // An unreadable value falls back to the same default the column uses.
  }
  return { w: 4, h: 4 };
}

/** A stored `grid_min_sizes` value, or null when it is absent/unreadable. */
export function parseStoredMinSizes(raw: unknown): MinSize[] | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return readMinSizes(JSON.parse(raw), 96);
  } catch {
    return null;
  }
}

/** The options an instance follows: its stored list, or its single floor as a one-entry list. */
export function instanceMinSizes(row: Pick<MinSizeRow, 'grid_min_w' | 'grid_min_h' | 'grid_min_sizes'>): MinSize[] {
  return parseStoredMinSizes(row.grid_min_sizes)
    ?? [{ w: Math.max(1, Math.round(row.grid_min_w)), h: Math.max(1, Math.round(row.grid_min_h)) }];
}

/** The look an instance has selected, from its stored settings (none when they are unreadable). */
function selectedLook(row: MinSizeRow): string | undefined {
  try {
    const config = JSON.parse(String(row.config ?? '{}'));
    return config && typeof config.look === 'string' ? config.look : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One UPDATE per instance whose floors or option list change. Only the floors are written, never the size.
 */
export function minSizeStatements(
  rows: MinSizeRow[],
  declared: Map<string, MinSize[]>,
  looks?: Map<string, LooksSpec | undefined>,
): { sql: string; params: (string | number | null)[] }[] {
  const statements: { sql: string; params: (string | number | null)[] }[] = [];
  for (const row of rows) {
    const widgetOptions = declared.get(row.widget_type);
    if (!widgetOptions) continue;
    // An instance with no look of its own (or one the package no longer has) is drawn with the package's default look, so
    // that is the look whose floors it follows, like a widget added today.
    const spec = looks?.get(row.widget_type);
    const saved = selectedLook(row);
    const look = saved && spec?.options.some(option => option.id === saved) ? saved : spec?.default;
    const options = lookMinSizes(spec, look) ?? widgetOptions;
    const floor = loosest(options);
    if (!floor) continue;
    const stored = row.grid_min_sizes ?? null;
    const nextList = JSON.stringify(options);
    if (stored === nextList && floor.w === row.grid_min_w && floor.h === row.grid_min_h) continue;
    // A one-entry list that matches the floor is the old representation; leave it without a redundant write.
    if (stored === null && options.length === 1 && floor.w === row.grid_min_w && floor.h === row.grid_min_h) continue;
    statements.push({
      sql: 'UPDATE widgets SET grid_min_w = ?, grid_min_h = ?, grid_min_sizes = ? WHERE id = ?',
      params: [floor.w, floor.h, nextList, row.id],
    });
  }
  return statements;
}

/** The stored size of an instance, as the settings route reads it. */
export interface InstanceSizeState {
  grid_min_w: number;
  grid_min_h: number;
  grid_w: number;
  grid_h: number;
}

/**
 * The size changes a look asks for when a person switches to it: the instance's floors follow the look's options
 * (lowered or raised), and the current size grows to the nearest allowed shape when it is not allowed. Null when
 * nothing changes.
 */
export function applyLookMinSize(
  current: InstanceSizeState,
  options: readonly MinSize[] | null,
  prefer?: 'w' | 'h',
): Partial<InstanceSizeState> | null {
  if (!options?.length) return null;
  const floor = loosest(options);
  if (!floor) return null;
  const target = nearestAllowed(options, current.grid_w, current.grid_h, prefer);
  if (
    current.grid_min_w === floor.w && current.grid_min_h === floor.h
    && target.w === current.grid_w && target.h === current.grid_h
  ) return null;
  return { grid_min_w: floor.w, grid_min_h: floor.h, grid_w: target.w, grid_h: target.h };
}
