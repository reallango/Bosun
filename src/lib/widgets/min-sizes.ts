/**
 * Alternative minimum footprints: the sizes a widget (or one of its looks) may have. A size is allowed when it is at
 * least as large as one option in both dimensions, so a widget can be wide and short or narrow and tall. Core keeps
 * the component-wise loosest floor for react-grid-layout and corrects an invalid resize to the nearest allowed shape.
 *
 * Pure (no I/O).
 */
export interface MinSize { w: number; h: number }

export interface MinSizeDeclaration {
  min_size?: MinSize | null;
  min_sizes?: readonly MinSize[] | null;
}

export interface LookMinSizeDeclaration {
  id: string;
  min_size?: MinSize | null;
  min_sizes?: readonly MinSize[] | null;
}

export interface LooksMinSizeDeclaration {
  options: readonly LookMinSizeDeclaration[];
}

export const MAX_MIN_SIZES = 4;
/** A package manifest uses the old 24-column units; an instance stores the fine 48-column units. */
export const GRID_UNITS_PER_MANIFEST = 2;
const BASE_COLS = 48;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Read one `{w, h}` size; manifest sizes are old units and may be multiples of 0.5. */
export function readMinSize(raw: unknown, max = 48): MinSize | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.w !== 'number' || typeof value.h !== 'number') return null;
  const w = value.w;
  const h = value.h;
  const valid = (n: number) => Number.isFinite(n) && n >= 0.5 && n <= max && Number.isInteger(n * 2);
  return valid(w) && valid(h) ? { w, h } : null;
}

/** Read a list of 1-4 alternative footprints; null when the list is malformed. */
export function readMinSizes(raw: unknown, max = 48): MinSize[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_MIN_SIZES) return null;
  const out: MinSize[] = [];
  for (const entry of raw) {
    const size = readMinSize(entry, max);
    if (!size) return null;
    out.push(size);
  }
  return out;
}

/** Convert one manifest size to the fine grid units an instance stores. */
export function toGridSize(size: MinSize): MinSize {
  return { w: Math.round(size.w * GRID_UNITS_PER_MANIFEST), h: Math.round(size.h * GRID_UNITS_PER_MANIFEST) };
}

/** Convert manifest footprint options to fine grid units. */
export function toGridSizes(sizes: readonly MinSize[]): MinSize[] {
  return sizes.map(toGridSize);
}

/** True when `a` is at least as large as `b` in both dimensions (so `b` adds nothing). */
export function dominates(a: MinSize, b: MinSize): boolean {
  return a.w >= b.w && a.h >= b.h;
}

/** Drop entries that are redundant because another option is smaller; equal sizes keep the first. */
export function dedupe(options: readonly MinSize[]): MinSize[] {
  return options.filter((option, index) => !options.some((other, otherIndex) => {
    if (otherIndex === index) return false;
    if (other.w === option.w && other.h === option.h) return otherIndex < index;
    return dominates(option, other);
  }));
}

/** A size is allowed when it reaches one option in both dimensions (no options means no floor). */
export function allows(options: readonly MinSize[], w: number, h: number): boolean {
  if (!options.length) return true;
  return options.some(option => w >= option.w && h >= option.h);
}

/** The component-wise smallest option: what react-grid-layout may use as minW/minH. */
export function loosest(options: readonly MinSize[]): MinSize | null {
  if (!options.length) return null;
  return {
    w: Math.min(...options.map(option => option.w)),
    h: Math.min(...options.map(option => option.h)),
  };
}

/** The single `min_size` column value that represents a list of alternative floors: the component-wise loosest option,
 * which is what the dashboard already uses for react-grid-layout; `min_sizes` corrects an invalid shape. */
export function minSizeColumn(options: readonly MinSize[]): MinSize {
  return loosest(options) ?? { w: 4, h: 4 };
}

/** The dimension a resize changed most; ties count as width. */
export function draggedDimension(oldItem: MinSize, newItem: MinSize): 'w' | 'h' {
  return Math.abs(newItem.w - oldItem.w) >= Math.abs(newItem.h - oldItem.h) ? 'w' : 'h';
}

/**
 * The allowed size reached by growing the least area. Ties keep the dimension being dragged as close as possible
 * (so dragging width prefers a wider option instead of adding rows).
 */
export function nearestAllowed(options: readonly MinSize[], w: number, h: number, prefer?: 'w' | 'h'): MinSize {
  if (!options.length || allows(options, w, h)) return { w, h };
  const candidates = options.map(option => ({ w: Math.max(w, option.w), h: Math.max(h, option.h) }));
  const area = (candidate: MinSize) => candidate.w * candidate.h;
  candidates.sort((a, b) => {
    const byArea = area(a) - area(b);
    if (byArea) return byArea;
    if (prefer === 'h') return (a.h - b.h) || (a.w - b.w);
    return (a.w - b.w) || (a.h - b.h);
  });
  return candidates[0];
}

/** Scale widths to a breakpoint. At another breakpoint, round up to a whole old column so a minimum never gets
 * narrower than the pre-fine-grid layout; lg keeps exact half-step minimums. Heights stay in rows. */
export function scaleOptions(options: readonly MinSize[], cols: number): MinSize[] {
  if (!Number.isFinite(cols) || cols < 1) return [...options];
  return dedupe(options.map(option => ({
    w: cols === BASE_COLS
      ? clamp(option.w, 1, cols)
      : clamp(2 * Math.ceil((option.w / 2) * cols / BASE_COLS), 1, cols),
    h: option.h,
  })));
}

// ---------------------------------------------------------------------------
// Floors in pixels
//
// A package states a floor in fine grid units, but what a widget needs is room on screen. The grid has a different number of
// columns at each screen size, so the same count of units is a very different width: 12 units are about 290 px on a laptop,
// 540 px on a 2200 px screen and 185 px on a tablet. The units a package declares are therefore anchored to the laptop
// geometry below (a 1200 px wide grid, 48 columns); at another screen size they are converted to the number of columns and
// rows that give at least the same pixels.
// ---------------------------------------------------------------------------

/** What the grid looks like at one width: the columns it has and how big they, the gaps and the rows are, in pixels. */
export interface GridGeometry {
  /** The width of the grid container. */
  width: number;
  cols: number;
  margin: number;
  rowHeight: number;
  /** The container padding on each side. */
  padding: number;
}

/** The laptop grid that a declared floor is measured on. */
export const REFERENCE_GEOMETRY: GridGeometry = { width: 1200, cols: 48, margin: 12, rowHeight: 19, padding: 4 };

const EPS = 1e-6;

export function columnWidth(g: GridGeometry): number {
  return (g.width - 2 * g.padding - (g.cols - 1) * g.margin) / g.cols;
}

/** The pixels a size takes on a geometry: its cells plus the gaps between them. */
export function sizeInPixels(size: MinSize, g: GridGeometry = REFERENCE_GEOMETRY): MinSize {
  return {
    w: size.w * columnWidth(g) + (size.w - 1) * g.margin,
    h: size.h * g.rowHeight + (size.h - 1) * g.margin,
  };
}

/** The fewest columns and rows whose pixels reach `px` on a geometry (at most every column; at least one of each). */
export function cellsForPixels(px: MinSize, g: GridGeometry): MinSize {
  const cols = Math.ceil((px.w + g.margin) / (columnWidth(g) + g.margin) - EPS);
  const rows = Math.ceil((px.h + g.margin) / (g.rowHeight + g.margin) - EPS);
  return { w: clamp(cols, 1, g.cols), h: Math.max(1, rows) };
}

/**
 * Declared floors (fine units on the laptop grid) as the cells that give the same pixels on `g`. On the laptop grid itself
 * this is the identity.
 */
export function pixelScaleOptions(options: readonly MinSize[], g: GridGeometry): MinSize[] {
  return dedupe(options.map(option => cellsForPixels(sizeInPixels(option), g)));
}

/** The options that apply to a look, falling back to the widget's own declaration. */
export function effectiveMinSizes(
  widget: MinSizeDeclaration | null | undefined,
  looks: LooksMinSizeDeclaration | null | undefined,
  lookId: unknown,
): MinSize[] {
  const look = typeof lookId === 'string' ? looks?.options.find(option => option.id === lookId) : undefined;
  const lookOptions = look?.min_sizes?.length ? look.min_sizes : look?.min_size ? [look.min_size] : null;
  if (lookOptions) return [...lookOptions];
  if (widget?.min_sizes?.length) return [...widget.min_sizes];
  if (widget?.min_size) return [widget.min_size];
  return [{ w: 1, h: 1 }];
}

/**
 * Why a list of alternative footprints is invalid, or null. Checks the entry count, redundancy, the widget's cap and
 * that a declared default reaches one option.
 */
export function minSizesProblem(
  options: readonly MinSize[],
  opts: { max?: MinSize | null; defaultSize?: MinSize | null } = {},
): string | null {
  if (options.length < 1 || options.length > MAX_MIN_SIZES) return `min_sizes must list 1-${MAX_MIN_SIZES} footprints`;
  for (const option of options) {
    if (opts.max && (option.w > opts.max.w || option.h > opts.max.h)) return 'min_sizes cannot be larger than max_size';
  }
  for (let i = 0; i < options.length; i++) {
    for (let j = i + 1; j < options.length; j++) {
      if (dominates(options[i], options[j]) || dominates(options[j], options[i])) {
        return 'min_sizes entries may not contain a redundant size that is at least as large as another';
      }
    }
  }
  if (opts.defaultSize && !allows(options, opts.defaultSize.w, opts.defaultSize.h)) {
    return 'default_size must satisfy at least one of the min_sizes options';
  }
  return null;
}
