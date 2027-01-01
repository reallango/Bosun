/**
 * Validation for custom widget definitions written through the API. Returns
 * column values ready for SQL (JSON columns serialised, booleans as 0/1), or
 * an error message.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import { minSizeColumn, minSizesProblem, readMinSize, readMinSizes, type MinSize } from '@/lib/widgets/min-sizes';
import { isPlatformId } from '@/lib/widgets/runtime/platform-ids';
import { SUPPORT_COLUMNS, supportColumnValues, isSupportsEntry } from '@/lib/widgets/runtime/legacy-keys';

const FIELD_TYPES = ['string', 'number', 'boolean', 'select', 'multiselect'];
const CATEGORIES = ['system', 'docker', 'gpu', 'ai', 'network', 'utility', 'advanced', 'custom'];

type SupportColumn = (typeof SUPPORT_COLUMNS)[number];
export type CustomWidgetColumns = Partial<Record<
  'display_name' | 'description' | 'icon' | 'category' | 'default_size' | 'min_size' | 'min_sizes' | 'max_size' | 'phone_height' | 'refresh_interval' |
  SupportColumn | 'config_schema' | 'enabled', string | number | null>>;

function size(v: any): { w: number; h: number } | null {
  return readMinSize(v);
}

function schema(v: any): string | null {
  if (!Array.isArray(v) || v.length > 20) return null;
  const out = [];
  for (const f of v) {
    if (!f || typeof f.key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(f.key)) return null;
    if (!FIELD_TYPES.includes(f.type)) return null;
    out.push({
      key: f.key,
      label: String(f.label ?? f.key).slice(0, 80),
      type: f.type,
      ...(f.description ? { description: String(f.description).slice(0, 200) } : {}),
      ...(f.placeholder ? { placeholder: String(f.placeholder).slice(0, 100) } : {}),
      ...(f.default !== undefined ? { default: f.default } : {}),
      ...(Array.isArray(f.options) ? { options: f.options.map(String).slice(0, 30) } : {}),
      ...(f.optionsFrom === 'metrics' ? { optionsFrom: 'metrics' } : {}),
      // Changing this setting needs this permission (a package declares it; the manifest check makes sure it exists).
      ...(typeof f.requires_permission === 'string' && /^[a-z][a-z0-9_.]{0,60}$/.test(f.requires_permission) ? { requires_permission: f.requires_permission } : {}),
      // Settings that belong together are shown under one heading in the settings dialog ("Camera", "Updates" ...).
      ...(typeof f.group === 'string' && f.group.trim() ? { group: String(f.group).trim().slice(0, 40) } : {}),
    });
  }
  return JSON.stringify(out);
}

export function sanitizeCustomWidget(body: any, creating: boolean): { values: CustomWidgetColumns; supports?: string[] } | { error: string } {
  const values: CustomWidgetColumns = {};
  if (body?.display_name !== undefined || creating) {
    const name = String(body?.display_name ?? '').trim();
    if (!name || name.length > 80) return { error: 'display_name is required (max 80 characters)' };
    values.display_name = name;
  }
  if (body?.description !== undefined) values.description = String(body.description).slice(0, 300);
  if (body?.icon !== undefined) values.icon = String(body.icon).replace(/[^a-z0-9-]/g, '').slice(0, 40) || 'puzzle';
  if (body?.category !== undefined) {
    if (!CATEGORIES.includes(body.category)) return { error: 'Unknown category' };
    values.category = body.category;
  }
  if (body?.min_size !== undefined && body?.min_sizes !== undefined) {
    return { error: 'min_size and min_sizes cannot both be set' };
  }
  if (!creating && body?.min_size !== undefined) values.min_sizes = null;
  const sizes: Partial<Record<'default_size' | 'min_size' | 'max_size', { w: number; h: number }>> = {};
  let minList: MinSize[] | null = null;
  for (const key of ['default_size', 'min_size', 'max_size'] as const) {
    if (body?.[key] !== undefined) {
      const s = size(body[key]);
      if (!s) return { error: `${key} must be {w, h} between 0.5 and 48 in half steps` };
      sizes[key] = s;
      values[key] = JSON.stringify(s);
    }
  }
  if (body?.min_sizes !== undefined) {
    const list = readMinSizes(body.min_sizes);
    if (!list) return { error: 'min_sizes must list 1-4 footprints of {w, h} between 0.5 and 48 in half steps' };
    minList = list;
    values.min_sizes = JSON.stringify(list);
    // The column is NOT NULL and old readers only know one floor; store its loosest option alongside the list.
    values.min_size = JSON.stringify(minSizeColumn(list));
  }
  // A manifest may leave a size out; the installer then uses 8x6 / 4x4, so validate against those.
  const defaultSize = sizes.default_size ?? (creating ? { w: 8, h: 6 } : undefined);
  if (minList) {
    const problem = minSizesProblem(minList, { max: sizes.max_size, defaultSize });
    if (problem) return { error: problem };
  } else {
    for (const other of ['default_size', 'min_size'] as const) {
      const max = sizes.max_size;
      const value = sizes[other] ?? (creating ? (other === 'default_size' ? { w: 8, h: 6 } : { w: 4, h: 4 }) : undefined);
      if (max && value && (max.w < value.w || max.h < value.h)) return { error: `max_size cannot be smaller than ${other}` };
    }
  }
  if (body?.phone_height !== undefined) {
    const h = Math.round(Number(body.phone_height));
    if (!(h >= 1 && h <= 48)) return { error: 'phone_height must be a whole number of rows from 1 to 48' };
    values.phone_height = h;
  }
  if (body?.refresh_interval !== undefined) {
    const r = Math.round(Number(body.refresh_interval));
    if (!(r >= 5 && r <= 3600)) return { error: 'refresh_interval must be 5-3600 seconds' };
    values.refresh_interval = r;
  }
  let supports: string[] | undefined;
  if (body?.supports !== undefined) {
    if (!Array.isArray(body.supports) || body.supports.length < 1 || body.supports.length > 32) return { error: 'supports must list 1-32 platform ids' };
    if (!body.supports.every(isSupportsEntry)) return { error: 'supports must list platform ids or family:posix / family:powershell' };
    if (new Set(body.supports).size !== body.supports.length) return { error: 'supports lists a platform twice' };
    supports = body.supports as string[];
    const supportValues = supportColumnValues(supports);
    SUPPORT_COLUMNS.forEach((column, i) => { values[column] = supportValues[i]; });
  }
  for (const key of [...SUPPORT_COLUMNS, 'enabled'] as const) {
    if (body?.[key] !== undefined) values[key] = body[key] ? 1 : 0;
  }
  if (body?.config_schema !== undefined) {
    const s = schema(body.config_schema);
    if (!s) return { error: 'config_schema must be a list of {key, label, type} fields' };
    values.config_schema = s;
  }
  // The old columns say whether the two built-in platforms are supported. A supports list is authoritative (it can
  // name other platforms too); otherwise both columns set to 0 is still refused.
  const columnsSet = SUPPORT_COLUMNS.every(column => values[column] !== undefined);
  if (!supports && columnsSet && SUPPORT_COLUMNS.every(column => values[column] === 0)) {
    return { error: 'A widget must support at least one platform' };
  }
  return { values, ...(supports ? { supports } : {}) };
}

/** Rows sent to the browser omit `spec`: it holds the commands a package widget runs. */
export function withoutSpec<T extends object>(row: T): Omit<T, 'spec'> {
  const { spec: _spec, ...rest } = row as T & { spec?: unknown };
  return rest as Omit<T, 'spec'>;
}
