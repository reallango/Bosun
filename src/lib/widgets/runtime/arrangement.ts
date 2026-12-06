/**
 * Arrangement of a `stat` or `gauges` block inside a widget: how many columns and rows its items take so each cell is as
 * large as it can be. Only the divisors of the item count are candidates (rows = items / columns), so every row holds the
 * same number of items and no row is left half empty. Pure (no I/O), so the choice can be tested on its own.
 */
import { TILE_FIT_CQW, TILE_VALUE_FLOOR_REM, type MinItemWidth } from './sizing';
import { tileLayout, type TileParts } from './tile-layout';

export type ArrangementKind = 'stat' | 'gauges';

export interface Arrangement {
  cols: number;
  rows: number;
  /** The width of one cell in px: the box less the gaps, shared out. */
  cellWidth: number;
  /** The height of one cell in px. */
  cellHeight: number;
}

export interface ArrangementOptions {
  /** The block's `minItemWidth` as a lower bound for a cell, in px. */
  minItemWidth?: number;
  /** The widest value of the block in characters, so a tile is never narrower than that value at the readable floor. */
  valueChars?: number;
  /**
   * The most columns the block allows (its `columns`). Inside a widget a fixed count would keep two tiles side by side in
   * a tall, narrow widget, so it only caps the arrangement: fewer columns (more rows) stay possible.
   */
  maxCols?: number;
  /** The optional parts of the block's tiles, so the predicted value size accounts for what shares the tile. */
  parts?: TileParts;
}

/** A `minItemWidth` in px (the rem values the fallback grid used, at 16px per rem). */
export const MIN_ITEM_WIDTH_PX: Record<MinItemWidth, number> = { xs: 88, sm: 112, md: 136, lg: 168 };

/** A stat tile reads best a little wider than it is tall. */
export const TARGET_TILE_ASPECT = 1.4;

/** How strongly a cell whose aspect is away from the target loses score (1 = a factor of 1 + |ln ratio|). */
const ASPECT_PENALTY = 1;

/** The card's horizontal padding (p-2.5) around a tile's value, in px. */
const TILE_PADDING_PX = 20;

/** CSS `rem` is 16px in this app (sizing.ts uses the same). */
const ROOT_FONT_PX = 16;

const EPSILON = 1e-9;
const FLOOR_PX = TILE_VALUE_FLOOR_REM * ROOT_FONT_PX;

/** How much larger a tile arrangement's values must be to beat a better-shaped one. */
const VALUE_WIN = 1.25;

/**
 * The smallest ring (px, the shorter side of its cell) that still shows its number inside the ring. A block's
 * `minItemWidth` only decides between arrangements that all reach this; below it the larger ring wins, since a wide
 * strip of tiny rings with overlapping numbers is worse than rings side by side that are a little narrower than asked.
 */
export const GAUGE_READABLE_PX = 64;

/** The divisors of `n`, ascending: the possible column counts of a balanced grid. */
export function divisors(n: number): number[] {
  const out: number[] = [];
  for (let d = 1; d <= n; d++) if (n % d === 0) out.push(d);
  return out;
}

/**
 * The narrowest cell in which a tile's value of `chars` characters still reaches the readable floor without splitting
 * (see `tileFitCqw` in sizing.ts): the fit font at a cell of this width is exactly the floor.
 */
export function tileMinWidth(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil((chars * TILE_VALUE_FLOOR_REM * ROOT_FONT_PX * 100) / TILE_FIT_CQW) + TILE_PADDING_PX;
}

/** A tile card's padding and border around its content (p-2.5 and 1px), on each axis. */
const CARD_INSET_PX = 22;
const TILE_VALUE_MAX_PX = 6 * ROOT_FONT_PX;

/**
 * The value size (px) a tile in a `cellWidth` x `cellHeight` cell would get: the same rules as the renderer (fit to the
 * value's length and the card's proportions, capped by the height the label and the other parts leave).
 */
export function predictedTileValuePx(cellWidth: number, cellHeight: number, chars: number, parts: TileParts = { bar: false, trend: false, sub: false }): number {
  const w = cellWidth - CARD_INSET_PX;
  const h = cellHeight - CARD_INSET_PX;
  if (w <= 0 || h <= 0) return 0;
  const layout = tileLayout(w, h, parts);
  const vw = layout.valueWidth;
  const room = Math.max(0.15 * vw, 0.25 * Math.min(vw, h));
  const fit = (TILE_FIT_CQW / 100) * vw / Math.max(1, chars);
  return Math.min(layout.valueHeight, room, fit, TILE_VALUE_MAX_PX);
}

/** How good one candidate is for its kind: a ring wants a square cell, a tile wants area near the target aspect. */
function cellScore(kind: ArrangementKind, cellWidth: number, cellHeight: number): number {
  if (cellWidth <= 0 || cellHeight <= 0) return Number.NEGATIVE_INFINITY;
  if (kind === 'gauges') return Math.min(cellWidth, cellHeight);
  const aspect = cellWidth / cellHeight;
  return (cellWidth * cellHeight) / (1 + ASPECT_PENALTY * Math.abs(Math.log(aspect / TARGET_TILE_ASPECT)));
}

/**
 * The balanced arrangement of `n` items in a `width` x `height` box (px). `gap` is the space between cells, in px.
 *
 * Every candidate splits the items evenly, so each row has the same number of items. A candidate whose cells are too
 * narrow (below the block's `minItemWidth`, or below what a tile's value needs at the readable floor) is left out; if
 * every candidate is too narrow the widest one wins, since width is then the binding constraint. Equal scores go to the
 * arrangement with fewer rows, which uses the width first.
 */
export function balancedArrangement(n: number, width: number, height: number, kind: ArrangementKind, gap = 8, opts: ArrangementOptions = {}): Arrangement {
  const count = Math.max(1, Math.floor(n));
  const g = Math.max(0, gap);
  const boxWidth = Math.max(0, width);
  const boxHeight = Math.max(0, height);
  const cap = opts.maxCols && opts.maxCols > 0 ? Math.floor(opts.maxCols) : count;
  // A tile list may use an unbalanced last row (five tiles as 3 + 2) when that shows the numbers larger; rings keep the
  // divisors, so every row of a gauge block stays full.
  const columnCounts = kind === 'stat'
    ? Array.from({ length: Math.min(count, cap) }, (_, i) => i + 1)
    : divisors(count).filter(cols => cols <= cap);
  const candidates = columnCounts.map(cols => {
    const rows = Math.ceil(count / cols);
    return {
      cols, rows,
      cellWidth: (boxWidth - g * (cols - 1)) / cols,
      cellHeight: (boxHeight - g * (rows - 1)) / rows,
    };
  });
  // Fewer rows first, so a tie keeps the wider arrangement.
  const ordered = [...candidates].sort((a, b) => a.rows - b.rows);
  const floor = Math.max(opts.minItemWidth ?? 0, kind === 'stat' ? tileMinWidth(opts.valueChars ?? 0) : 0);
  // Rings: the larger square cell. Tiles: the better shape, unless another arrangement shows the values clearly larger
  // (at least VALUE_WIN times): a tall, narrow grid of tiles with 16px numbers loses to a stack that shows them at 45px.
  const valueOf = (c: Arrangement) => kind === 'stat' ? predictedTileValuePx(c.cellWidth, c.cellHeight, opts.valueChars ?? 4, opts.parts) : 0;
  // A tile whose value cannot even reach the readable floor is clipped; leave it out rather than render it.
  const eligible = ordered.filter(c => c.cellWidth >= floor && c.cellHeight > 0 && (kind !== 'stat' || valueOf(c) >= FLOOR_PX));
  if (!eligible.length) {
    // Nothing reaches the readable floor. Squeezing every tile into one column of slivers clips them all, while a tile's
    // value shrinks with its cell's width, so the arrangement that shows the values largest wins even below the floor.
    // Only when no cell can show a value at all does the widest one win.
    if (kind === 'stat') {
      let bestFit: Arrangement | null = null;
      let bestValue = 0;
      for (const c of ordered) {
        if (c.cellHeight <= 0) continue;
        const value = valueOf(c);
        if (value > bestValue + EPSILON) { bestFit = c; bestValue = value; }
      }
      if (bestFit) return bestFit;
    }
    return ordered.reduce((best, c) => (c.cellWidth > best.cellWidth ? c : best));
  }
  let best = eligible[0];
  for (const candidate of eligible.slice(1)) {
    const value = valueOf(candidate);
    const bestValue = valueOf(best);
    const score = cellScore(kind, candidate.cellWidth, candidate.cellHeight);
    const bestScore = cellScore(kind, best.cellWidth, best.cellHeight);
    const clearlyLarger = kind === 'stat' && value > bestValue * VALUE_WIN;
    const clearlySmaller = kind === 'stat' && value * VALUE_WIN < bestValue;
    if (clearlyLarger || (!clearlySmaller && score > bestScore + EPSILON)) best = candidate;
  }
  if (kind === 'gauges' && cellScore(kind, best.cellWidth, best.cellHeight) < GAUGE_READABLE_PX) {
    // The width floor left only rings too small to read: take the arrangement with the largest ring instead.
    for (const c of ordered) if (cellScore(kind, c.cellWidth, c.cellHeight) > cellScore(kind, best.cellWidth, best.cellHeight) + EPSILON) best = c;
  }
  return best;
}

/** The CSS grid template that lays the items out in `arrangement`. */
export function gridTemplate(arrangement: Arrangement): { gridTemplateColumns: string; gridTemplateRows: string } {
  return {
    gridTemplateColumns: `repeat(${arrangement.cols}, minmax(0, 1fr))`,
    gridTemplateRows: `repeat(${arrangement.rows}, minmax(0, 1fr))`,
  };
}
