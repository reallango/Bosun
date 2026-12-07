/**
 * Expandable rows (widget API level 27): a row of a list (a `meters` bar, a ring of a `gauges` list, a table row) can
 * carry a list of its own, such as the datasets of a ZFS pool. The block says where that list lives in the row (`path`) and
 * how a line looks (`item`, the same template as a meters row). A row with nothing at `path` has no expander, so the same
 * spec serves hosts whose rows never nest. Pure (no I/O): validation and the lines are testable on their own.
 */
import { fail, isObj, FIELD_RE, type Validated } from './spec-util';
import { meterRowView, validateMeterItem, visibleMeterRows, type MeterItem, type MeterRowView } from './meters';
import { getPath } from './spec';

/** The most lines one row shows; more are cut (the list scrolls, but a runaway list must not flood the page). */
export const MAX_EXPAND_LINES = 500;

export interface ExpandSpec {
  /** Where the row's own list is, relative to the row (a dotted path, e.g. `children`). */
  path: string;
  /** How each line of that list is written: `label`, `value` (a percentage by default), `sub`, `thresholds`, `unit`. */
  item: MeterItem;
}

/** Validate the optional `expand` of a block or table view. */
export function validateExpand(raw: unknown, where: string): Validated<ExpandSpec | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isObj(raw)) return fail(`${where}: "expand" must be an object like {"path": "children", "item": {"label": "{mountPoint}", "value": "{usagePercent}"}}`);
  if (typeof raw.path !== 'string' || !FIELD_RE.test(raw.path)) return fail(`${where}: "expand.path" must be a dotted path inside a row`);
  const item = validateMeterItem(raw.item, `${where} expand`);
  if (!item.ok) return item;
  return { ok: true, value: { path: raw.path, item: item.value } };
}

/** True when at least one of the rows has a list to open. When none has, no row reserves room for a chevron. */
export function anyExpandable(spec: ExpandSpec | undefined, rows: readonly unknown[]): boolean {
  return !!spec && rows.some(row => expandLines(spec, row).length > 0);
}

/** The lines under one row (empty when the row has no list at the path, so it gets no expander). */
export function expandLines(spec: ExpandSpec | undefined, row: unknown): MeterRowView[] {
  if (!spec || !row || typeof row !== 'object') return [];
  return visibleMeterRows(spec.item, getPath(row, spec.path)).slice(0, MAX_EXPAND_LINES).map(child => meterRowView(spec.item, child));
}
