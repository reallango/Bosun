import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireRole } from '@/lib/auth/middleware';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { ok, fail, failFrom } from '@/lib/api/response';
import { sanitizeCustomWidget, withoutSpec } from '@/lib/widgets/custom-widget-input';
import { minSizesProblem, readMinSize, readMinSizes } from '@/lib/widgets/min-sizes';
import { markCatalogChanged } from '@/lib/mcp/list-changed';
import { supportsOfRow, type CustomWidgetRow } from '@/components/widgets/registry-loader';
import { LEGACY_PLATFORM_IDS, SUPPORT_COLUMNS, SUPPORT_COLUMNS_SQL } from '@/lib/widgets/runtime/legacy-keys';

/** The row as the browser gets it: no spec and no package manifest, plus the derived platform list. */
function publicWidget(row: CustomWidgetRow) {
  const { package_manifest: _manifest, ...rest } = row;
  return { ...withoutSpec(rest), supports: supportsOfRow(row) };
}

/**
 * Admin management of one database-defined widget type: rename, resize
 * defaults, restrict platforms, edit config fields, enable/disable. Compiled
 * built-ins are read-only.
 */

export async function GET(request: NextRequest, { params }: { params: Promise<{ type: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { type } = await params;
  try {
    const res = await rqlite.query('SELECT w.*, p.manifest AS package_manifest FROM custom_widgets w LEFT JOIN widget_packages p ON p.id = w.package_id WHERE w.type = ?', [type]);
    const rows = rowsToObjects(res);
    if (!rows.length) return fail('Custom widget not found', 404);
    const row = rows[0] as unknown as CustomWidgetRow;
    return ok({ widget: publicWidget(row) });
  } catch (error) {
    return failFrom(error);
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ type: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  const { type } = await params;
  try {
    const existing = await rqlite.query(`SELECT ${SUPPORT_COLUMNS_SQL}, default_size, min_size, min_sizes, max_size FROM custom_widgets WHERE type = ?`, [type]);
    if (!existing.values?.length) return fail('Custom widget not found (built-in types are read-only)', 404);
    const body = await request.json();
    const v = sanitizeCustomWidget(body, false);
    if ('error' in v) return fail(v.error);
    const [linuxColumn, windowsColumn] = SUPPORT_COLUMNS as (keyof typeof v.values)[];
    const linux = v.values[linuxColumn] ?? Number(existing.values[0][0]);
    const windows = v.values[windowsColumn] ?? Number(existing.values[0][1]);
    if (!linux && !windows) return fail('A widget must support at least one platform');
    // The columns only know the two built-in ids; other platform ids are declared by the package manifest.
    if (v.supports && v.supports.some(id => !LEGACY_PLATFORM_IDS.includes(id))) {
      return fail('Platforms other than Linux and Windows are set by the widget package');
    }
    const parse = (raw: unknown) => { try { return JSON.parse(String(raw)); } catch { return null; } };
    const def = readMinSize(parse(v.values.default_size ?? existing.values[0][2]));
    const min = readMinSize(parse(v.values.min_size !== undefined ? v.values.min_size : existing.values[0][3]));
    const minList = readMinSizes(parse(v.values.min_sizes !== undefined ? v.values.min_sizes : existing.values[0][4]));
    const max = parse(v.values.max_size ?? existing.values[0][5]);
    if (minList) {
      const problem = minSizesProblem(minList, { max, defaultSize: def });
      if (problem) return fail(problem);
    } else {
      if (def && min && (Number(def.w) < Number(min.w) || Number(def.h) < Number(min.h))) return fail('The default size cannot be smaller than the smallest size');
      if (max && min && (Number(max.w) < Number(min.w) || Number(max.h) < Number(min.h))) return fail('max_size cannot be smaller than the smallest size');
    }
    if (max && def && (Number(max.w) < Number(def.w) || Number(max.h) < Number(def.h))) return fail('max_size cannot be smaller than the default size');
    const cols = Object.keys(v.values) as (keyof typeof v.values)[];
    if (!cols.length) return fail('No updatable fields provided');
    await rqlite.execute(
      `UPDATE custom_widgets SET ${cols.map(c => `${c} = ?`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE type = ?`,
      [...cols.map(c => v.values[c]), type]);
    // A package widget's enabled state and display name decide its MCP tools; tell open MCP streams.
    markCatalogChanged();
    const updated = await rqlite.query('SELECT w.*, p.manifest AS package_manifest FROM custom_widgets w LEFT JOIN widget_packages p ON p.id = w.package_id WHERE w.type = ?', [type]);
    const row = rowsToObjects(updated)[0] as unknown as CustomWidgetRow;
    return ok({ widget: publicWidget(row) });
  } catch (error) {
    return failFrom(error);
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ type: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  const { type } = await params;
  try {
    // Widgets of a deleted type would render as "unknown" with no way back.
    const inUse = await rqlite.query('SELECT COUNT(*) FROM widgets WHERE widget_type = ?', [type]);
    const count = Number(inUse.values?.[0]?.[0] || 0);
    if (count > 0) return fail(`Cannot delete: ${count} widget instance(s) still use this type`, 409);
    const r = await rqlite.execute('DELETE FROM custom_widgets WHERE type = ? AND builtin = 0 AND package_id IS NULL', [type]);
    if (!r.rows_affected) return fail('Custom widget not found, built-in, or provided by a widget package (disable it, or remove the package in Settings → Widgets)', 404);
    return ok({ deleted: true });
  } catch (error) {
    return failFrom(error);
  }
}
