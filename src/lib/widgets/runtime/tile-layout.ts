/**
 * How a stat tile uses its measured box: which optional parts still fit (trend line, bar, sub-line), whether it is laid
 * out side by side (a wide, short tile), and how tall and wide its value may be. The label is never given up: it is
 * what says what the number is. Pure, so the arrangement can predict a tile's value size for every candidate grid
 * without rendering it, and the renderer uses the same numbers.
 */
import { TILE_VALUE_FLOOR_REM, SIZE_SCALE, type BlockSize } from './sizing';

const ROOT_FONT_PX = 16;
const FLOOR_PX = TILE_VALUE_FLOOR_REM * ROOT_FONT_PX;

/** The optional parts a tile has. */
export interface TileParts {
  bar: boolean;
  trend: boolean;
  sub: boolean;
}

export interface TileLayout {
  /** Label and value on the left, the trend line filling the right (a wide, short tile). */
  horizontal: boolean;
  /** The parts that still fit. */
  show: TileParts;
  /** The most room a value's line(s) may take, in px of height (a 1-line value's font size is at most this). */
  valueHeight: number;
  /** The width the value has, in px (the left column of a horizontal tile). */
  valueWidth: number;
}

/** A tile is laid out side by side when its box is at least this many times wider than tall. */
export const HORIZONTAL_ASPECT = 3;

/** The line height both FILL_LABEL and FILL_SUB set (`leading-[1.25]`); without it the line inherits a fixed 20px. */
export const LINE_HEIGHT = 1.25;

/**
 * The height of the label line, sized as FILL_LABEL is (clamp(0.85rem, max(3.4cqw, 5cqmin), 1.1rem), line-height 1.25).
 * `scale` is the block's size scale (`labelFontSize` multiplies the font by it: sm 0.85, md 1, lg 1.2).
 */
export function labelLinePx(width: number, height: number, scale = 1): number {
  const font = Math.min(1.1 * ROOT_FONT_PX, Math.max(0.85 * ROOT_FONT_PX, 0.034 * width, 0.05 * Math.min(width, height)));
  return font * scale * LINE_HEIGHT;
}

/** The height of the sub-line, sized as FILL_SUB is (clamp(0.7rem, max(3cqw, 4.5cqmin), 0.9rem), line-height 1.25). */
export function subLinePx(width: number, height: number): number {
  const font = Math.min(0.9 * ROOT_FONT_PX, Math.max(0.7 * ROOT_FONT_PX, 0.03 * width, 0.045 * Math.min(width, height)));
  return font * LINE_HEIGHT;
}

/** The height of a sparkline, sized as SPARKLINE is (clamp(0.9rem, min(16cqw, 22cqh), 5rem)). */
export function sparklinePx(width: number, height: number): number {
  return Math.min(5 * ROOT_FONT_PX, Math.max(0.9 * ROOT_FONT_PX, Math.min(0.16 * width, 0.22 * height)));
}

const BAR_PX = 6;

/**
 * Lay out one tile whose content box is `width` x `height` px. `gap` is the space between its parts (gap-1 or gap-0.5);
 * `size` is the block's size, which scales the label.
 * Parts are given up while the value would have less than ~1.5x the readable floor: first the trend line, then the
 * sub-line, then the bar.
 */
export function tileLayout(width: number, height: number, parts: TileParts, gap = 4, size: BlockSize = 'md'): TileLayout {
  const w = Math.max(0, width);
  const h = Math.max(0, height);
  const label = labelLinePx(w, h, SIZE_SCALE[size]);
  if (parts.trend && h > 0 && w >= HORIZONTAL_ASPECT * h) {
    // Wide and short: the number keeps the full height under its label, the trend line takes the right half.
    const bar = parts.bar ? BAR_PX + gap : 0;
    const valueHeight = Math.max(0, h - label - gap - bar);
    return { horizontal: true, show: { bar: parts.bar, trend: true, sub: false }, valueHeight, valueWidth: Math.max(0, w * 0.5 - 2 * gap) };
  }
  const show = { ...parts };
  const room = () => {
    const extras = [show.bar ? BAR_PX : 0, show.trend ? sparklinePx(w, h) : 0, show.sub ? subLinePx(w, h) : 0].filter(x => x > 0);
    return h - label - extras.reduce((a, b) => a + b, 0) - gap * (1 + extras.length);
  };
  const enough = FLOOR_PX * 1.5;
  if (show.trend && room() < enough) show.trend = false;
  if (show.sub && room() < enough) show.sub = false;
  if (show.bar && room() < FLOOR_PX) show.bar = false;
  return { horizontal: false, show, valueHeight: Math.max(0, room()), valueWidth: w };
}

/** A stat card's padding and border with the normal (not tight) padding: p-2.5 on each side plus a 1px border. */
export const CARD_NORMAL_CHROME_PX = 2 * 10 + 2;

/**
 * Whether a stat card is short enough for the tight layout. Decided from the card's OUTER height, which the grid sets
 * (the card has size containment), never from its content box: the tight layout uses smaller padding, so a content
 * box measured under one choice would argue for the other and the tile would flip between them on every frame.
 * The threshold is the content height the card would have with the normal padding.
 */
export function shortCardFromOuter(outerHeight: number, contentThreshold: number): boolean {
  return outerHeight > 0 && outerHeight - CARD_NORMAL_CHROME_PX < contentThreshold;
}
