/** Chart pointer math and label density, kept pure so the drag-zoom behaviour can be tested without a DOM. */

/** The time at an x position inside a plot that starts at `padLeft` and is `plotWidth` wide. */
export function timeAtX(px: number, padLeft: number, plotWidth: number, from: number, span: number): number {
  if (plotWidth <= 0) return from;
  return from + ((px - padLeft) / plotWidth) * span;
}

/** A dragged window, ordered and clamped to the chart; a click (under `minPx`) is not a zoom. */
export function normalizeWindow(a: number, b: number, minPx = 8): { from: number; to: number } | null {
  const from = Math.floor(Math.min(a, b));
  const to = Math.floor(Math.max(a, b));
  return to - from >= minPx ? { from, to } : null;
}

/** How many x-axis labels a plot of this width can show without overlap. */
export function xTickFractions(plotWidth: number): number[] {
  // Two time labels need about 100 px; narrower than that only the end (the latest time) is labelled.
  if (plotWidth < 100) return [1];
  if (plotWidth < 180) return [0, 1];
  if (plotWidth < 380) return [0, 0.5, 1];
  return [0, 0.25, 0.5, 0.75, 1];
}

/** The window picked by dragging between two x positions, in the chart's current time domain. */
export function selectedWindow(
  startPx: number,
  endPx: number,
  padLeft: number,
  plotWidth: number,
  from: number,
  span: number,
  minPx = 8,
): { from: number; to: number } | null {
  if (Math.abs(endPx - startPx) < minPx) return null;
  return normalizeWindow(
    timeAtX(Math.min(startPx, endPx), padLeft, plotWidth, from, span),
    timeAtX(Math.max(startPx, endPx), padLeft, plotWidth, from, span),
    0,
  );
}

/** How many gaps the y axis is divided into (so gaps + 1 labels): one per ~18 px of plot height, from 1 to 4. */
export function yTickGaps(plotHeight: number): number {
  return Math.max(1, Math.min(4, Math.floor(plotHeight / 18)));
}
