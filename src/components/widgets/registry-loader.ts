import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { findAdapter } from '@/lib/os/registry';
import { WidgetDefinition, WidgetConfigField } from '@/types/widget';
import { loosest, readMinSizes } from '@/lib/widgets/min-sizes';
import { supportsFromColumns, supportsOfRawWidget, supportsCovers } from '@/lib/widgets/runtime/legacy-keys';
import { widgetRegistry, getWidgetDefinition as getBuiltinDefinition } from './registry';

/**
 * Resolve the widget definitions available to a server (server-side only).
 *
 * Built-in definitions are compiled into `registry.ts`; custom definitions are
 * rows in `custom_widgets`. Both are merged here so every consumer (the Add
 * Widget picker, the create route's sizing and platform check, the settings
 * dialog's config fields) sees one list and one lookup.
 *
 * A package widget's data and screen are declared in its package (see lib/widgets/runtime); the database row
 * only describes it, so admins can retune it without a rebuild.
 */

export interface CustomWidgetRow {
  id: string;
  type: string;
  display_name: string;
  description: string | null;
  icon: string | null;
  category: string | null;
  default_size: string | null;
  min_size: string | null;
  min_sizes: string | null;
  max_size: string | null;
  phone_height: number | null;
  refresh_interval: number | null;
  config_schema: string | null;
  enabled: number;
  builtin: number;
  package_id?: string | null;
  /** widget_packages.source of the package that provides the type (joined in). */
  package_source?: string | null;
  /** widget_packages.manifest of the package that provides the type (joined in). */
  package_manifest?: string | null;
}

/**
 * Custom widget types that can be registered: they need a data source (a
 * snapshot section mapping) and a component, i.e. they are known to the code
 * but not compiled into the registry.
 */

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw == null) return fallback;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function optionalSize(raw: unknown): { w: number; h: number } | undefined {
  const v = parseJson<{ w?: unknown; h?: unknown } | null>(raw, null);
  const w = Math.round(Number(v?.w));
  const h = Math.round(Number(v?.h));
  return w >= 1 && h >= 1 ? { w, h } : undefined;
}

/**
 * The platform ids a row's package supports. The two old columns only know linux and windows; any other id lives in
 * the package manifest (the least invasive place without a schema change).
 */
export function supportsOfRow(row: CustomWidgetRow): string[] {
  const manifest = parseJson<{ widgets?: Record<string, unknown>[] } | null>(row.package_manifest, null);
  const widget = manifest?.widgets?.find(w => w.type === row.type);
  if (widget) return supportsOfRawWidget(widget);
  return supportsFromColumns(row);
}

/** Convert a `custom_widgets` row into the shared WidgetDefinition shape. */
export function customRowToDefinition(row: CustomWidgetRow): WidgetDefinition {
  const phoneHeight = Math.round(Number(row.phone_height));
  const minSizes = readMinSizes(parseJson(row.min_sizes, null)) ?? undefined;
  const minSize = parseJson(row.min_size, { w: 4, h: 4 });
  const supports = supportsOfRow(row);
  return {
    type: row.type,
    displayName: row.display_name,
    description: row.description || '',
    icon: row.icon || 'puzzle',
    category: (row.category as WidgetDefinition['category']) || 'custom',
    defaultSize: parseJson(row.default_size, { w: 8, h: 6 }),
    minSize: (minSizes && loosest(minSizes)) || minSize,
    minSizes,
    maxSize: optionalSize(row.max_size),
    phoneHeight: phoneHeight >= 1 ? phoneHeight : undefined,
    refreshInterval: row.refresh_interval ?? 30,
    backgroundPollable: true,
    isCustom: true,
    origin: row.package_source === 'github' || row.package_source === 'bundled' ? 'optional' : 'custom',
    packageId: row.package_id ?? undefined,
    supports,
    supportsLinux: supportsCovers(supports, 'linux', 'posix'),
    supportsWindows: supportsCovers(supports, 'windows', 'powershell'),
    configSchema: parseJson<WidgetConfigField[]>(row.config_schema, []),
  };
}

/** Does this definition run on the given platform? Defaults to yes. */
export function supportsPlatform(def: WidgetDefinition, platform: string | null | undefined): boolean {
  const adapter = findAdapter(platform);
  if (!adapter) return false;
  if (def.supports) return supportsCovers(def.supports, adapter.id, adapter.family);
  return adapter.windows ? def.supportsWindows !== false : def.supportsLinux !== false;
}

export async function getCustomWidgetDefinitions(): Promise<WidgetDefinition[]> {
  try {
    const res = await rqlite.query(`SELECT w.*, p.source AS package_source, p.manifest AS package_manifest FROM custom_widgets w LEFT JOIN widget_packages p ON p.id = w.package_id WHERE w.enabled = 1 ORDER BY w.display_name`);
    return rowsToObjects(res).map(r => customRowToDefinition(r as unknown as CustomWidgetRow));
  } catch {
    return [];
  }
}

/**
 * All widget definitions (built-ins first, then custom) for a server platform.
 * When `platform` is omitted every definition is returned.
 */
export async function getWidgetDefinitions(platform?: string | null): Promise<WidgetDefinition[]> {
  const all = [...Object.values(widgetRegistry), ...(await getCustomWidgetDefinitions())];
  if (platform === undefined || platform === null) return all;
  return all.filter(d => supportsPlatform(d, platform));
}

/** Look up one definition (built-in or custom, enabled or not), regardless of platform. */
export async function resolveWidgetDefinition(type: string): Promise<WidgetDefinition | undefined> {
  const builtin = getBuiltinDefinition(type);
  if (builtin) return builtin;
  try {
    const res = await rqlite.query('SELECT w.*, p.source AS package_source, p.manifest AS package_manifest FROM custom_widgets w LEFT JOIN widget_packages p ON p.id = w.package_id WHERE w.type = ?', [type]);
    const rows = rowsToObjects(res);
    return rows.length ? customRowToDefinition(rows[0] as unknown as CustomWidgetRow) : undefined;
  } catch {
    return undefined;
  }
}
