/**
 * How a `fields` list fits its measured box. The natural row pitch is a text-xs line, a 1.5 bar and a 1.5 row gap;
 * when the box is shorter, the gap shrinks first, then the line height, then the bar, each to a readable floor. Only
 * when even those floors do not fit does the list scroll.
 */
export interface FieldListFit {
  rows: number;
  bars: number;
  gapPx: number;
  lineHeightPx: number;
  barHeightPx: number;
  contentHeightPx: number;
  /** True only when the floor values still do not fit the measured box. */
  scroll: boolean;
  tolerancePx: number;
}

/** The outer body hides up to this many pixels of sub-pixel rounding overflow. */
export const FIELD_FIT_TOLERANCE_PX = 2;

const NATURAL = { gap: 6, line: 16, bar: 6 } as const;
const FLOOR = { gap: 1, line: 12, bar: 2 } as const;

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

export function fieldListFit(count: number, bars: number, height: number): FieldListFit {
  const rows = Math.max(0, Math.floor(count));
  const barRows = Math.min(rows, Math.max(0, Math.floor(bars)));
  const total = (gap: number, line: number, bar: number) =>
    rows * line + barRows * bar + Math.max(0, rows - 1) * gap;
  const result = (gap: number, line: number, bar: number, scroll: boolean): FieldListFit => ({
    rows, bars: barRows, gapPx: gap, lineHeightPx: line, barHeightPx: bar,
    contentHeightPx: total(gap, line, bar), scroll, tolerancePx: FIELD_FIT_TOLERANCE_PX,
  });

  if (rows === 0) return result(NATURAL.gap, NATURAL.line, NATURAL.bar, false);
  // Before the list has a measured height, keep the reading size.
  if (!(height > 0)) return result(NATURAL.gap, NATURAL.line, NATURAL.bar, false);

  // Round down to whole pixels and fit the box itself, not a tolerance band: overflow-auto draws a bar for 1px.
  const limit = Math.max(0, Math.floor(height));
  if (total(NATURAL.gap, NATURAL.line, NATURAL.bar) <= limit) return result(NATURAL.gap, NATURAL.line, NATURAL.bar, false);

  // 1. Tighten the row gap.
  const gap = rows > 1
    ? clamp(Math.floor((limit - rows * NATURAL.line - barRows * NATURAL.bar) / (rows - 1)), FLOOR.gap, NATURAL.gap)
    : NATURAL.gap;
  if (total(gap, NATURAL.line, NATURAL.bar) <= limit) return result(gap, NATURAL.line, NATURAL.bar, false);

  // 2. Tighten the line height.
  const line = clamp(Math.floor((limit - (rows - 1) * gap - barRows * NATURAL.bar) / rows), FLOOR.line, NATURAL.line);
  if (total(gap, line, NATURAL.bar) <= limit) return result(gap, line, NATURAL.bar, false);

  // 3. Tighten the bars. If the floor still misses, the outer body scrolls.
  const bar = barRows > 0
    ? clamp(Math.floor((limit - (rows - 1) * gap - rows * line) / barRows), FLOOR.bar, NATURAL.bar)
    : FLOOR.bar;
  return result(gap, line, bar, total(gap, line, bar) > limit);
}
