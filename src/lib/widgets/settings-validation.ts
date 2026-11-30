/**
 * The settings dialog's rules, enforced on the route as well: a widget's look must be one it offers, and a size must
 * reach at least one of the minimum footprints the instance (or the selected look) needs. Pure, so the route and its
 * test share it.
 */
import { lookMinSizes, type LooksSpec } from './runtime/looks';
import { allows, type MinSize } from './min-sizes';

/** An unknown look cannot be saved: the dialog only offers the declared ones. */
export function lookProblem(looks: LooksSpec | undefined, look: unknown): string | null {
  if (!looks || look === undefined || look === null) return null;
  if (typeof look === 'string' && looks.options.some(o => o.id === look)) return null;
  return `Unknown look ${JSON.stringify(look)}; choose one of: ${looks.options.map(o => o.id).join(', ')}`;
}

/** A size that reaches none of the allowed footprints cannot be saved. */
export function sizeProblem(
  looks: LooksSpec | undefined, look: unknown, gridW: number | undefined, gridH: number | undefined,
  minW: number, minH: number, minSizes?: MinSize[],
): string | null {
  if (gridW === undefined && gridH === undefined) return null;
  const selected = typeof look === 'string' ? look : undefined;
  const options = lookMinSizes(looks, selected) ?? (minSizes?.length ? minSizes : [{ w: Math.max(1, minW), h: Math.max(1, minH) }]);
  const w = gridW ?? Math.max(1, minW);
  const h = gridH ?? Math.max(1, minH);
  const where = selected && lookMinSizes(looks, selected) ? ` for the "${selected}" look` : '';
  if (allows(options, w, h)) return null;
  const shapes = options.map(option => `${option.w}x${option.h}`).join(', ');
  return `grid_w x grid_h must reach at least one allowed size (${shapes})${where} (got ${w}x${h})`;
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
  /** The instance's own alternative floors, when it has them. */
  minSizes?: MinSize[];
}

export function widgetSettingsProblem(input: WidgetSettingsCheck): string | null {
  return lookProblem(input.looks, input.config.look)
    ?? sizeProblem(input.looks, input.config.look, input.gridW, input.gridH, input.minW, input.minH, input.minSizes);
}
