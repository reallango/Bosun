'use client';

import type { CSSProperties, ReactNode, Ref } from 'react';
import { useMeasuredSize } from '@/components/dashboard/widget-size';
import { balancedArrangement, gridTemplate, MIN_ITEM_WIDTH_PX, type Arrangement, type ArrangementKind } from '@/lib/widgets/runtime/arrangement';
import type { MinItemWidth } from '@/lib/widgets/runtime/sizing';
import type { TileParts } from '@/lib/widgets/runtime/tile-layout';

/** The cell gap of a filling grid in px: the comfortable and the compact spacing (gap-2 and 0.375rem). */
export const ITEM_GAP_PX = 8;
export const ITEM_GAP_COMPACT_PX = 6;

export interface ItemGridBoxProps {
  /** The measured arrangement; null before the box is measured. */
  arrangement: Arrangement | null;
  /** The cell gap in px; without it the class keeps its own gap. */
  gap?: number;
  className: string;
  children?: ReactNode;
  innerRef?: Ref<HTMLDivElement>;
}

/** The grid element of a stat or gauge block: the arrangement sets its template, the class sets everything else. */
export function ItemGridBox({ arrangement, gap, className, children, innerRef }: ItemGridBoxProps) {
  const style: CSSProperties = {
    ...(arrangement ? gridTemplate(arrangement) : {}),
    ...(gap !== undefined ? { gap } : {}),
  };
  return <div ref={innerRef} className={className} style={Object.keys(style).length ? style : undefined}>{children}</div>;
}

export interface ItemGridProps {
  /** Inside a widget, filling its body (a dialog or page keeps the reading layout). */
  fill: boolean;
  /** The block's `columns`: inside a widget the most columns the arrangement may use; elsewhere the fixed count. */
  columns?: number;
  minItemWidth?: MinItemWidth;
  kind: ArrangementKind;
  /** How many items actually render (after `when` and `alternatives`). */
  count: number;
  /** The widest value of the block, in characters: a tile is never narrower than it needs at the readable floor. */
  valueChars: number;
  /** The optional parts of the block's tiles (bar, trend line, sub-line): they share a tile with its value. */
  parts?: TileParts;
  compact: boolean;
  className: string;
  children: ReactNode;
}

/**
 * A stat or gauge grid that fills a widget: it measures its own box and lays the items out in the balanced arrangement for
 * that box, so the tiles or rings rearrange as the widget is resized. A block's `columns` caps the columns (a tall,
 * narrow widget still stacks its items). Before the first measurement the class alone decides the layout.
 */
export function ItemGrid({ fill, columns, minItemWidth, kind, count, valueChars, parts, compact, className, children }: ItemGridProps) {
  const { ref, info } = useMeasuredSize<HTMLDivElement>();
  const gap = compact ? ITEM_GAP_COMPACT_PX : ITEM_GAP_PX;
  const arrangement = fill && info.width > 0 && info.height > 0
    ? balancedArrangement(count, info.width, info.height, kind, gap, { minItemWidth: MIN_ITEM_WIDTH_PX[minItemWidth ?? 'md'], valueChars, maxCols: columns, parts })
    : null;
  return <ItemGridBox innerRef={ref} arrangement={arrangement} gap={fill ? gap : undefined} className={className}>{children}</ItemGridBox>;
}
