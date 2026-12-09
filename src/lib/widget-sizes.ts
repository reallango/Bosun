import type { GridBreakpoint, GridRect, WidgetLayouts } from '@/types/dashboard';
import { allows, loosest, nearestAllowed, pixelScaleOptions, readMinSizes, REFERENCE_GEOMETRY, type GridGeometry, type MinSize } from '@/lib/widgets/min-sizes';

// Size presets for widgets on the fine 48-column grid. Two fine columns and one margin equal one old column.

export interface SizePreset {
  id: string;
  name: string;
  gridW: number;
  gridH: number;
  description: string;
}

export const SIZE_PRESETS: SizePreset[] = [
  // Small sizes
  { id: 'tiny', name: 'Tiny', gridW: 6, gridH: 4, description: '6x4' },
  { id: 'small', name: 'Small', gridW: 8, gridH: 6, description: '8x6' },
  { id: 'medium-sm', name: 'Medium (S)', gridW: 12, gridH: 8, description: '12x8' },
  // Medium sizes
  { id: 'medium', name: 'Medium', gridW: 16, gridH: 10, description: '16x10' },
  { id: 'medium-lg', name: 'Medium (L)', gridW: 24, gridH: 12, description: '24x12' },
  // Wide sizes
  { id: 'wide-sm', name: 'Wide (S)', gridW: 24, gridH: 6, description: '24x6' },
  { id: 'wide', name: 'Wide', gridW: 32, gridH: 8, description: '32x8' },
  { id: 'wide-lg', name: 'Wide (L)', gridW: 40, gridH: 10, description: '40x10' },
  // Large sizes
  { id: 'large', name: 'Large', gridW: 24, gridH: 16, description: '24x16' },
  { id: 'large-xl', name: 'Large (XL)', gridW: 32, gridH: 20, description: '32x20' },
  // Full width
  { id: 'full', name: 'Full Width', gridW: 48, gridH: 12, description: '48x12' },
  { id: 'full-tall', name: 'Full (Tall)', gridW: 48, gridH: 24, description: '48x24' },
];

export const DEFAULT_SIZE_PRESET = SIZE_PRESETS[2]; // Medium (S) 12x8

/** The presets that reach one of a look's allowed footprints (no options means every preset is allowed). */
export function sizePresetsFor(options: readonly MinSize[]): SizePreset[] {
  return SIZE_PRESETS.filter(preset => allows(options, preset.gridW, preset.gridH));
}

/**
 * The allowed footprints themselves, for those that are not already a preset, smallest first. The presets start at 6x4, 8x6, 12x8,
 * 16x10, so a look whose floor is 12x5 or 9x7 would otherwise never be offered its own smallest size in the Size list.
 */
export function floorPresetsFor(options: readonly MinSize[]): SizePreset[] {
  return options
    .filter(o => !SIZE_PRESETS.some(p => p.gridW === o.w && p.gridH === o.h))
    .map(o => ({ id: `floor-${o.w}x${o.h}`, name: 'Smallest', gridW: o.w, gridH: o.h, description: `${o.w}x${o.h}` }))
    .sort((a, b) => a.gridW * a.gridH - b.gridW * b.gridH);
}

// ---------------------------------------------------------------------------
// Responsive grid scheme
//
// Breakpoints are compared against the *grid container* width (not the
// viewport). `lg` has 48 fine columns (two fine columns and one margin equal
// one old column); wider screens get proportionally more columns so a widget
// stays roughly the same pixel width, narrower ones fewer. xs/xxs stack every
// widget full width.
//
//   bp    min width  cols  rowHeight  margin
//   xxl   2200       72    20         16
//   xl    1600       60    19         14
//   lg    1200       48    19         12
//   md     996       40    19         10
//   sm     768       24    19         10
//   xs     480        8    18          8   (stacked)
//   xxs      0        4    18          8   (stacked)
// ---------------------------------------------------------------------------


export const BASE_COLS = 48;

export const GRID_BREAKPOINTS: Record<GridBreakpoint, number> = {
  xxl: 2200,
  xl: 1600,
  lg: 1200,
  md: 996,
  sm: 768,
  xs: 480,
  xxs: 0,
};

/**
 * How far past a breakpoint the width must move before the grid switches to the other size. Each size has its own saved
 * arrangement, so a page near a breakpoint whose width changes by a scrollbar (~15px) would otherwise swap arrangements,
 * which changes the page height, which brings the scrollbar back or takes it away: the widgets slide back and forth.
 */
export const BREAKPOINT_HYSTERESIS_PX = 32;

const BREAKPOINT_ORDER: GridBreakpoint[] = (Object.keys(GRID_BREAKPOINTS) as GridBreakpoint[]).sort((a, b) => GRID_BREAKPOINTS[a] - GRID_BREAKPOINTS[b]);

/** The size for a width with no history: the largest whose minimum the width reaches. */
export function breakpointForWidth(width: number): GridBreakpoint {
  let out: GridBreakpoint = BREAKPOINT_ORDER[0];
  for (const bp of BREAKPOINT_ORDER) if (width >= GRID_BREAKPOINTS[bp]) out = bp;
  return out;
}

/**
 * The breakpoint thresholds while `current` is shown: its own minimum a little lower and the next size's a little higher,
 * so the width must move clearly past a boundary to change size. Passed to the grid as its `breakpoints`, so the grid's
 * own choice always matches `stickyBreakpoint`.
 */
export function stickyBreakpoints(current: GridBreakpoint | null): Record<GridBreakpoint, number> {
  const out = { ...GRID_BREAKPOINTS };
  if (!current) return out;
  const i = BREAKPOINT_ORDER.indexOf(current);
  if (GRID_BREAKPOINTS[current] > 0) out[current] = Math.max(0, GRID_BREAKPOINTS[current] - BREAKPOINT_HYSTERESIS_PX);
  const next = BREAKPOINT_ORDER[i + 1];
  if (next) out[next] = GRID_BREAKPOINTS[next] + BREAKPOINT_HYSTERESIS_PX;
  return out;
}

/** The size to show for `width` when `current` is shown now (null: none yet). */
export function stickyBreakpoint(width: number, current: GridBreakpoint | null): GridBreakpoint {
  const thresholds = stickyBreakpoints(current);
  let out: GridBreakpoint = BREAKPOINT_ORDER[0];
  for (const bp of BREAKPOINT_ORDER) if (width >= thresholds[bp]) out = bp;
  return out;
}

export const GRID_COLS: Record<GridBreakpoint, number> = {
  xxl: 72,
  xl: 60,
  lg: 48,
  md: 40,
  sm: 24,
  xs: 8,
  xxs: 4,
};

export const GRID_ROW_HEIGHT: Record<GridBreakpoint, number> = {
  xxl: 20,
  xl: 19,
  lg: 19,
  md: 19,
  sm: 19,
  xs: 18,
  xxs: 18,
};

export const GRID_MARGIN: Record<GridBreakpoint, [number, number]> = {
  xxl: [16, 16],
  xl: [14, 14],
  lg: [12, 12],
  md: [10, 10],
  sm: [10, 10],
  xs: [8, 8],
  xxs: [8, 8],
};

/**
 * The grid geometry at a breakpoint for a container `width` (the breakpoint's own minimum width when the width is not known).
 * The width is rounded down to a multiple of 16 px, so floors only change in steps while a window is being resized, and
 * never come out smaller than the pixels they stand for.
 */
export function geometryFor(bp: GridBreakpoint, width?: number): GridGeometry {
  const known = typeof width === 'number' && Number.isFinite(width) && width > 0;
  const raw = known ? width : Math.max(GRID_BREAKPOINTS[bp], 320);
  return {
    width: bp === 'lg' && !known ? REFERENCE_GEOMETRY.width : Math.max(64, Math.floor(raw / 16) * 16),
    cols: GRID_COLS[bp],
    margin: GRID_MARGIN[bp][0],
    rowHeight: GRID_ROW_HEIGHT[bp],
    padding: 4,
  };
}

/** Breakpoints where widgets are stacked in a single full-width column. */
export const STACKED_BREAKPOINTS: GridBreakpoint[] = ['xs', 'xxs'];

export interface LayoutSource {
  id: string;
  grid_x?: number | null;
  grid_y?: number | null;
  grid_w?: number | null;
  grid_h?: number | null;
  grid_min_w?: number | null;
  grid_min_h?: number | null;
  /** Alternative minimum footprints, as JSON text (or an already parsed list). */
  grid_min_sizes?: string | MinSize[] | null;
  /** Optional cap, in fine base columns/rows, scaled per breakpoint like `grid_min_*`. */
  grid_max_w?: number | null;
  grid_max_h?: number | null;
  /** Rows to use when the widget is stacked on a phone, instead of the 6-24 row clamp. */
  phone_height?: number | null;
  layouts?: WidgetLayouts | null;
}

export interface GridItem extends GridRect {
  i: string;
  /** True when the stored or derived size was below this screen's pixel floor, so the item was made larger to fit. */
  adjusted?: boolean;
  /** Set when the item had to become wider: the rows it occupied before, so only its own row's neighbours are moved aside. */
  rowH?: number;
  minW?: number;
  minH?: number;
  /** The scaled alternative footprints; react-grid-layout uses loosest(minSizes) as minW/minH. */
  minSizes?: MinSize[];
  maxW?: number;
  maxH?: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const int = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback);

export function lgRect(w: LayoutSource): GridRect {
  return {
    x: Math.max(0, int(w.grid_x, 0)),
    y: Math.max(0, int(w.grid_y, 0)),
    w: clamp(int(w.grid_w, 8), 1, BASE_COLS),
    h: Math.max(1, int(w.grid_h, 6)),
  };
}

/** Scale a base-column cap like the minimum options; never below the widget's minimum. */
function scaleMax(max: number | null | undefined, cols: number, min: number | undefined) {
  if (!max || max <= 0) return undefined;
  return clamp(Math.round((max * cols) / BASE_COLS), min ?? 1, cols);
}


/** The instance's option list, or its single floor as a one-entry list. */
function minOptionsOf(w: LayoutSource): MinSize[] | null {
  if (Array.isArray(w.grid_min_sizes) && w.grid_min_sizes.length) return w.grid_min_sizes;
  if (typeof w.grid_min_sizes === 'string' && w.grid_min_sizes) {
    try {
      const parsed = readMinSizes(JSON.parse(w.grid_min_sizes), 96);
      if (parsed) return parsed;
    } catch {
      // An unreadable list falls back to the single floor the row still stores.
    }
  }
  if (w.grid_min_w || w.grid_min_h) {
    return [{ w: w.grid_min_w && w.grid_min_w > 0 ? w.grid_min_w : 1, h: w.grid_min_h && w.grid_min_h > 0 ? w.grid_min_h : 1 }];
  }
  return null;
}

const maxHeight = (max: number | null | undefined) => (max && max > 0 ? Math.max(1, int(max, 1)) : undefined);

/** Clamp a stored rect so it fits the breakpoint's column count (and an optional maximum). */
function fitRect(r: GridRect, cols: number, maxW?: number, maxH?: number): GridRect {
  const w = clamp(int(r.w, 1), 1, Math.min(cols, maxW ?? cols));
  return {
    w,
    x: clamp(int(r.x, 0), 0, cols - w),
    y: Math.max(0, int(r.y, 0)),
    h: clamp(Math.max(1, int(r.h, 3)), 1, maxH ?? Number.MAX_SAFE_INTEGER),
  };
}

/**
 * Make an item at least as large as one of its pixel floors. A size saved on a larger screen, or derived from it by scaling
 * the columns, can be narrower or shorter in pixels than a widget needs here. It first grows TALLER inside the columns it
 * already has (a narrower, taller allowed shape) when that costs only a few rows, so it keeps its place in the row and nothing
 * around it has to move; otherwise it widens, to the closest allowed shape.
 */
function fitToFloors(item: GridItem, cols: number): GridItem {
  const options = item.minSizes;
  if (!options?.length || allows(options, item.w, item.h)) return item;
  const tall = options
    .filter(option => option.w <= item.w && (!item.maxH || Math.max(item.h, option.h) <= item.maxH))
    .map(option => Math.max(item.h, option.h))
    .sort((a, b) => a - b)[0];
  // Taller only while that is a modest change (a few rows); a widget that would have to double its height widens instead,
  // and the neighbours it runs into are moved over (settleRows).
  if (tall !== undefined && tall - item.h <= Math.max(3, Math.ceil(item.h * 0.4))) return { ...item, h: tall, adjusted: true };
  const near = nearestAllowed(options, item.w, item.h, 'w');
  const w = clamp(near.w, 1, Math.min(cols, item.maxW ?? cols));
  const h = item.maxH ? Math.min(near.h, item.maxH) : near.h;
  if (w === item.w && h === item.h) return item;
  return { ...item, w, h, x: clamp(item.x, 0, cols - w), adjusted: true, ...(w > item.w ? { rowH: item.h } : {}) };
}

/**
 * Where a widget that had to widen now runs into the next one in its row, move that neighbour sideways instead of letting the
 * grid push it down a row (which turns a row into a staircase): the neighbour starts where the wider widget ends and, when
 * that leaves too little room before the screen's edge, narrows to the room there if one of its allowed shapes still fits,
 * or becomes taller (a narrower allowed shape). A neighbour that cannot do either is left for the grid to move.
 */
function settleRows(items: GridItem[], cols: number): GridItem[] {
  const out = items.map(item => ({ ...item }));
  const order = [...out].sort((a, b) => a.y - b.y || a.x - b.x);
  for (let index = 0; index < order.length; index++) {
    const left = order[index];
    if (left.rowH === undefined) continue;
    for (const right of order.slice(index + 1)) {
      // Only what starts to the right of it within the rows it used to occupy; the row below is the grid's to move.
      if (right.y >= left.y + left.rowH || right.y + right.h <= left.y || right.x <= left.x || right.x >= left.x + left.w) continue;
      const x = left.x + left.w;
      const room = cols - x;
      if (room < 1) continue;
      const w = Math.min(right.w, room);
      const options = right.minSizes ?? [];
      if (allows(options, w, right.h)) {
        Object.assign(right, { x, w, adjusted: true });
        continue;
      }
      // Narrowing is not allowed, but a little more width is if the screen still has the room.
      const need = options.filter(option => option.h <= right.h).map(option => option.w).sort((a, b) => a - b)[0];
      if (need !== undefined && need <= room && (!right.maxW || need <= right.maxW)) {
        Object.assign(right, { x, w: need, adjusted: true, ...(need > right.w ? { rowH: right.h } : {}) });
        continue;
      }
      const tall = options.filter(option => option.w <= w && (!right.maxH || Math.max(right.h, option.h) <= right.maxH))
        .map(option => Math.max(right.h, option.h)).sort((a, b) => a - b)[0];
      if (tall !== undefined) Object.assign(right, { x, w, h: tall, adjusted: true });
    }
  }
  return out;
}

/**
 * Layout for one breakpoint: saved per-breakpoint rect if present, otherwise
 * derived from lg (scaled horizontally; stacked full width on xs/xxs).
 */
export function layoutForBreakpoint(widgets: LayoutSource[], bp: GridBreakpoint, width?: number): GridItem[] {
  const cols = GRID_COLS[bp];
  const geometry = geometryFor(bp, width);

  if (bp === 'lg') {
    // An lg layout someone arranged on an lg screen (`layouts.lg`) wins over the base layout, which follows the last edit.
    return settleRows(widgets.map(w => {
      const options = minOptionsOf(w);
      const minSizes = options ? pixelScaleOptions(options, geometry) : undefined;
      const floor = minSizes ? loosest(minSizes) : null;
      const minW = floor?.w;
      const maxW = scaleMax(w.grid_max_w, cols, minW);
      const maxH = maxHeight(w.grid_max_h);
      const minH = floor ? Math.min(floor.h, maxH ?? Infinity) : undefined;
      return fitToFloors({ i: w.id, ...fitRect(w.layouts?.lg ?? lgRect(w), cols, maxW, maxH), minW, minH, minSizes, maxW, maxH }, cols);
    }), cols);
  }

  if (STACKED_BREAKPOINTS.includes(bp)) {
    // Saved stacked layouts win; otherwise stack in lg reading order.
    const ordered = [...widgets].sort((a, b) => {
      const ra = lgRect(a);
      const rb = lgRect(b);
      return ra.y - rb.y || ra.x - rb.x;
    });
    const half = Math.floor(cols / 2);
    const entries = ordered.map(w => {
      const maxH = maxHeight(w.grid_max_h);
      const options = minOptionsOf(w);
      const minSizes = options ? pixelScaleOptions(options, geometry) : undefined;
      // Full width always fits every option, so the floor is the shortest of them.
      const fits = minSizes?.filter(option => option.w <= cols).map(option => option.h) ?? [];
      const minH = fits.length ? Math.min(...fits) : undefined;
      const saved = w.layouts?.[bp];
      // A widget may say how tall it wants to be on a phone; the rest keep the 6-24 row clamp.
      const wanted = w.phone_height && w.phone_height > 0
        ? clamp(int(w.phone_height, 6), 1, 96)
        : clamp(lgRect(w).h, Math.max(6, minH || 0), 24);
      const h = maxH ? Math.min(wanted, maxH) : wanted;
      // Where the screen is wide enough for two, a widget that has an allowed shape that narrow shares the row (not on a phone).
      const halfH = !saved && cols >= 8 && half >= 2
        ? (minSizes ?? []).filter(option => option.w <= half && (!maxH || option.h <= maxH)).map(option => option.h).sort((a, b) => a - b)[0]
        : undefined;
      return { w, maxH, minSizes, minH, saved, h, halfH };
    });
    const out: GridItem[] = [];
    let y = 0;
    for (let index = 0; index < entries.length; index++) {
      const e = entries[index];
      const { w, maxH, minSizes, minH } = e;
      if (e.saved) {
        const rect = fitRect(e.saved, cols, undefined, maxH);
        const height = Math.max(rect.h, Math.min(minH ?? 0, maxH ?? Infinity));
        out.push({ i: w.id, ...rect, h: height, ...(height !== rect.h ? { adjusted: true } : {}), minH, minSizes, maxH });
        continue;
      }
      const next = entries[index + 1];
      if (e.halfH !== undefined && next && !next.saved && next.halfH !== undefined) {
        const hl = Math.max(e.h, e.halfH);
        const hr = Math.max(next.h, next.halfH);
        const height = Math.max(hl, hr);
        out.push({ i: w.id, x: 0, y, w: half, h: maxH ? Math.min(height, maxH) : height, minH, minSizes, maxH });
        out.push({ i: next.w.id, x: half, y, w: cols - half, h: next.maxH ? Math.min(height, next.maxH) : height, minH: next.minH, minSizes: next.minSizes, maxH: next.maxH });
        y += height;
        index++;
        continue;
      }
      out.push({ i: w.id, x: 0, y, w: cols, h: e.h, minH, minSizes, maxH });
      y += e.h;
    }
    return out;
  }

  const factor = cols / BASE_COLS;
  return settleRows(widgets.map(w => {
    const options = minOptionsOf(w);
    const minSizes = options ? pixelScaleOptions(options, geometry) : undefined;
    const floor = minSizes ? loosest(minSizes) : null;
    const minW = floor?.w;
    const maxW = scaleMax(w.grid_max_w, cols, minW);
    const maxH = maxHeight(w.grid_max_h);
    const minH = floor ? Math.min(floor.h, maxH ?? Infinity) : undefined;
    const saved = w.layouts?.[bp];
    if (saved) return fitToFloors({ i: w.id, ...fitRect(saved, cols, maxW, maxH), minW, minH, minSizes, maxW, maxH }, cols);
    const r = lgRect(w);
    // Scale both edges (not x and w separately) so widgets that touch on lg
    // still touch instead of overlapping after rounding, which would make the
    // grid push one of them down a row.
    const left = Math.round(r.x * factor);
    const right = Math.round((r.x + r.w) * factor);
    const width = clamp(right - left, Math.min(cols, Math.max(2, minW ?? 0)), Math.min(cols, maxW ?? cols));
    const x = clamp(left, 0, cols - width);
    const h = maxH ? Math.min(r.h, maxH) : r.h;
    return fitToFloors({ i: w.id, x, y: r.y, w: width, h, minW, minH, minSizes, maxW, maxH }, cols);
  }), cols);
}

// ---------------------------------------------------------------------------
// Editing: one base layout that follows the last edit, plus per-size overrides
//
// widgets.grid_* is the *base* layout in fine 48-column units. Every screen size
// without its own arrangement is derived from it (scaled, or stacked on
// phones). An edit on a multi-column size saves that size's arrangement as an
// override (`layouts[bp]`, `layouts.lg` for lg) AND becomes the new base, so
// arranging a dashboard once on any screen carries over to the other sizes the
// person never arranged. Sizes that were arranged keep their override until
// they are reset. Phone (stacked) edits only save the phone override.
//
// Old data stays valid: without `layouts.lg`, lg shows the base exactly as before.
// ---------------------------------------------------------------------------

/** Scale a rect from `cols` columns to the 48-column base (both edges, so neighbours keep touching). */
export function toBaseRect(r: GridRect, cols: number): GridRect {
  if (cols === BASE_COLS) return { ...r };
  const f = BASE_COLS / cols;
  const left = clamp(Math.round(r.x * f), 0, BASE_COLS - 1);
  const right = clamp(Math.round((r.x + r.w) * f), left + 1, BASE_COLS);
  return { x: left, y: r.y, w: right - left, h: r.h };
}

export interface LayoutEditResult {
  /** New base rect (widgets.grid_*), when the edit moves the base. */
  grid?: GridRect;
  /** The widget's complete new per-size overrides. */
  layouts: WidgetLayouts;
}

/** What an edit of one widget's rect at breakpoint `bp` stores. */
export function applyLayoutEdit(current: WidgetLayouts | null | undefined, bp: GridBreakpoint, rect: GridRect): LayoutEditResult {
  const layouts: WidgetLayouts = { ...(current ?? {}), [bp]: { x: rect.x, y: rect.y, w: rect.w, h: rect.h } };
  if (STACKED_BREAKPOINTS.includes(bp)) return { layouts };
  return { layouts, grid: toBaseRect(rect, GRID_COLS[bp]) };
}

/** "Use this arrangement on every screen size": the base becomes this layout and every other override is dropped. */
export function applyLayoutEverywhere(bp: GridBreakpoint, rect: GridRect): LayoutEditResult {
  const own = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  return { grid: toBaseRect(own, GRID_COLS[bp]), layouts: bp === 'lg' ? {} : { [bp]: own } };
}

/** "Reset this screen size": drop the override so the size follows the base layout again. */
export function resetLayoutAt(current: WidgetLayouts | null | undefined, bp: GridBreakpoint): WidgetLayouts {
  const next: WidgetLayouts = { ...(current ?? {}) };
  delete next[bp];
  return next;
}

/** Does any widget have its own arrangement at `bp`? (lg counts only with `layouts.lg`, since grid_* is the base.) */
export function hasOwnLayout(widgets: LayoutSource[], bp: GridBreakpoint): boolean {
  return widgets.some(w => !!w.layouts?.[bp]);
}

/** Human name of a breakpoint for the editor ("Large screens (1600 px and up)"). */
export const BREAKPOINT_LABELS: Record<GridBreakpoint, string> = {
  xxl: 'Extra-wide screens',
  xl: 'Large screens',
  lg: 'Laptops',
  md: 'Small laptops',
  sm: 'Tablets',
  xs: 'Phones (landscape)',
  xxs: 'Phones',
};

/** The layouts of every breakpoint; `width` is the measured container width, used for the breakpoint being shown. */
export function buildResponsiveLayouts(widgets: LayoutSource[], width?: number, shown?: GridBreakpoint): Record<GridBreakpoint, GridItem[]> {
  const out = {} as Record<GridBreakpoint, GridItem[]>;
  (Object.keys(GRID_COLS) as GridBreakpoint[]).forEach(bp => {
    out[bp] = layoutForBreakpoint(widgets, bp, bp === shown ? width : undefined);
  });
  return out;
}
