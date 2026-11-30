/**
 * How a meters list fits its box. The list prefers another column over scrolling; when one column is all the width
 * allows, the row pitch shrinks the font, bar and gap down to a small floor before the list scrolls.
 */
export interface MeterColumnLayout {
  columns: number;
  rows: number;
  rowPitch: number;
  fontPx: number;
  barPx: number;
  gapY: number;
  scroll: boolean;
}

const MIN_COLUMN_WIDTH = 128;
const MIN_ROW_PITCH = 10;
const MIN_FONT_PX = 8.8; // 0.55rem
const MAX_FONT_PX = 13.6; // 0.85rem
const MAX_BAR_PX = 12.8; // 0.8rem
const MAX_BAR_COMPACT_PX = 9.6; // 0.6rem

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

export function meterColumnLayout(count: number, width: number, height: number, compact = false): MeterColumnLayout {
  const items = Math.max(0, Math.floor(count));
  if (items === 0) return { columns: 1, rows: 0, rowPitch: 0, fontPx: MIN_FONT_PX, barPx: 2, gapY: compact ? 2 : 4, scroll: false };

  const columnGap = compact ? 8 : 12;
  const columns = width > 0
    ? Math.min(items, Math.max(1, Math.floor((width + columnGap) / (MIN_COLUMN_WIDTH + columnGap))))
    : 1;
  const rows = Math.ceil(items / columns);

  let gapY = compact ? 2 : 4;
  let rowPitch = height > 0 ? Math.max(0, height - gapY * (rows - 1)) / rows : 0;
  // A tight box gets the smallest gap before it gets a scrollbar.
  if (height > 0 && rowPitch < MIN_ROW_PITCH && gapY > 1) {
    gapY = 1;
    rowPitch = Math.max(0, height - gapY * (rows - 1)) / rows;
  }

  return {
    columns,
    rows,
    rowPitch,
    fontPx: clamp(rowPitch * 0.55, MIN_FONT_PX, Math.min(MAX_FONT_PX, Math.max(rowPitch, MIN_ROW_PITCH))),
    barPx: clamp(rowPitch * 0.22, 2, compact ? MAX_BAR_COMPACT_PX : MAX_BAR_PX),
    gapY,
    scroll: height > 0 && rowPitch < MIN_ROW_PITCH,
  };
}
