/** How tall each chart may be when several unit groups share the space under the range controls. Pure. */

export const CHART_HEIGHT_FLOOR = 60;
const LEGEND_ROW_HEIGHT = 20;
const GROUP_GAP = 8;

/**
 * The height for each chart in a body of `availableHeight` pixels. Every group keeps a legend row; the remaining
 * height is shared. A chart never drops below `floor`, so the body scrolls instead of hiding the graph.
 */
export function chartHeightFor(availableHeight: number, groups: number, floor = CHART_HEIGHT_FLOOR): number {
  const count = Math.max(1, Math.floor(groups) || 1);
  const usable = Math.max(0, availableHeight - count * LEGEND_ROW_HEIGHT - (count - 1) * GROUP_GAP);
  return Math.max(floor, Math.floor(usable / count));
}
