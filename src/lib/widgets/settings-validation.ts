/**
 * The settings dialog's rules, enforced on the route as well: a widget's look must be one it offers, and a size must
 * not be smaller than the floor the instance (or the selected look) needs. Pure, so the route and its test share it.
 */
import { lookMinSize, type LooksSpec } from './runtime/looks';

/** An unknown look cannot be saved: the dialog only offers the declared ones. */
export function lookProblem(looks: LooksSpec | undefined, look: unknown): string | null {
  if (!looks || look === undefined || look === null) return null;
  if (typeof look === 'string' && looks.options.some(o => o.id === look)) return null;
  return `Unknown look ${JSON.stringify(look)}; choose one of: ${looks.options.map(o => o.id).join(', ')}`;
}

/** A size below the floor the current look (or the instance) needs cannot be saved. */
export function sizeProblem(
  looks: LooksSpec | undefined, look: unknown, gridW: number | undefined, gridH: number | undefined,
  minW: number, minH: number,
): string | null {
  const selected = typeof look === 'string' ? look : undefined;
  const floor = lookMinSize(looks, selected);
  const floorW = Math.max(1, floor?.w ?? minW);
  const floorH = Math.max(1, floor?.h ?? minH);
  const where = floor && selected ? ` for the "${selected}" look` : '';
  if (gridW !== undefined && gridW < floorW) return `grid_w must be at least ${floorW}${where} (got ${gridW})`;
  if (gridH !== undefined && gridH < floorH) return `grid_h must be at least ${floorH}${where} (got ${gridH})`;
  return null;
}

export interface WidgetSettingsCheck {
  looks: LooksSpec | undefined;
  /** The merged config the save would store. */
  config: Record<string, unknown>;
  /** A size the caller sent; an omitted size keeps the instance's current one and is not checked. */
  gridW?: number;
  gridH?: number;
  /** The instance's own floor (widgets.grid_min_w / grid_min_h). */
  minW: number;
  minH: number;
}

export function widgetSettingsProblem(input: WidgetSettingsCheck): string | null {
  return lookProblem(input.looks, input.config.look)
    ?? sizeProblem(input.looks, input.config.look, input.gridW, input.gridH, input.minW, input.minH);
}
