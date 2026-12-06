import { internalError } from '@/lib/api/response';
import { findFreeSpot } from '@/lib/widgets/placement';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { denyGuardedConfigChange } from '@/lib/widgets/config-guard-http';
import { resolveWidgetDefinition, supportsPlatform } from '@/components/widgets/registry-loader';
import { visibleDashboards, visibleWidgets } from '@/lib/widgets/visibility';
import { serverVisible } from '@/lib/permissions/effective';
import { loadWidgetSpec } from '@/lib/widgets/runtime/execute';
import { viewFilter } from '@/lib/widgets/runtime/resource-check';
import { effectiveMinSizes, loosest, nearestAllowed, toGridSize, toGridSizes } from '@/lib/widgets/min-sizes';
import { looksInGridUnits } from '@/lib/widgets/runtime/looks';
import crypto from 'crypto';

export async function GET(request: NextRequest, { params }: { params: Promise<{ dashboardId: string }> }) {
    const auth = await requireAuth(request);
    if (auth instanceof NextResponse) return auth;
    const { dashboardId } = await params;
    try {
        const result = await rqlite.query('SELECT * FROM widgets WHERE dashboard_id = ? ORDER BY grid_y, grid_x', [dashboardId]);
        const widgets = (await visibleWidgets(auth, rowsToObjects(result) as any[])).map((w: any) => ({
            ...w,
            config: typeof w.config === 'string' ? JSON.parse(w.config) : w.config || {},
        }));
        return NextResponse.json({ data: { widgets } });
    } catch (error) {
        console.error('Get dashboard widgets error:', error);
        return internalError(error);
    }
}


export async function POST(request: NextRequest, { params }: { params: Promise<{ dashboardId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = await requirePermission(auth, 'dashboards.edit');
  if (roleError) return roleError;
  const { dashboardId } = await params;
  try {
    const { widget_type, server_id, config, title_override, grid_x, grid_y, grid_w, grid_h } = await request.json();
    if (!widget_type||!server_id) return NextResponse.json({ error: { message: 'widget_type and server_id required' } }, { status: 400 });
    // A widget needs a dashboard to live on: one that does not exist (or that this caller cannot see) is refused, not
    // inserted as an orphan row nothing would ever show.
    const dash = await rqlite.query('SELECT * FROM dashboards WHERE id = ?', [dashboardId]);
    if (!dash.values?.length || (await visibleDashboards(auth, rowsToObjects(dash) as any[])).length === 0) {
      return NextResponse.json({ error: { message: 'Dashboard not found' } }, { status: 404 });
    }
    // Nobody places a widget on a server they cannot see.
    if (!(await serverVisible(auth, String(server_id)))) return NextResponse.json({ error: { message: 'Server not found' } }, { status: 404 });
    const def = await resolveWidgetDefinition(widget_type);
    if (!def) {
      const { widgetTypeApiProblem } = await import('@/lib/widgets/package-api-level');
      const newer = await widgetTypeApiProblem(String(widget_type)).catch(() => null);
      return NextResponse.json({ error: { message: newer ?? `Unknown widget type: ${widget_type}`, ...(newer ? { code: 'NEWER_BOSUN_REQUIRED' } : {}) } }, { status: newer ? 422 : 400 });
    }
    const loaded = await loadWidgetSpec(widget_type);
    // A package widget needs its data permission for that server, so nobody can place a widget they could not see.
    if (def.packageId) {
      const dataSpec = loaded?.spec.data;
      if (dataSpec?.permission && !(await viewFilter(auth, dataSpec.permission, String(server_id), dataSpec.resources))) {
        const denied = await requirePermission(auth, dataSpec.permission, server_id); if (denied) return denied;
      }
    }
    // Platform support and enabled state are enforced here, not just hidden in the picker.
    const srv = await rqlite.query('SELECT platform FROM servers WHERE id = ?', [server_id]);
    if (!srv.values?.length) return NextResponse.json({ error: { message: 'Server not found' } }, { status: 404 });
    const platform = (srv.values[0][0] as string) || 'linux';
    if (!supportsPlatform(def, platform)) {
      return NextResponse.json({ error: { message: `${def.displayName} is not available on ${platform} servers` } }, { status: 400 });
    }
    if (def.isCustom) {
      const enabled = await rqlite.query('SELECT enabled FROM custom_widgets WHERE type = ?', [widget_type]);
      if (Number(enabled.values?.[0]?.[0]) !== 1) {
        return NextResponse.json({ error: { message: `${def.displayName} is disabled` } }, { status: 400 });
      }
    }
    // Seed config from the definition's field defaults; explicit values win.
    const defaults = Object.fromEntries((def.configSchema || []).filter(f => f.default !== undefined).map(f => [f.key, f.default]));
    // A setting the package guards with a permission (requires_permission) may only be given another value than its default by someone holding it.
    const guardDenied = await denyGuardedConfigChange(auth, server_id, def.configSchema, defaults, config);
    if (guardDenied) return guardDenied;
    const initialConfig = {
      ...defaults,
      ...(config && typeof config === 'object' ? config : {}),
    };
    const wid = crypto.randomUUID();
    // Use user-provided grid_w/grid_h if explicitly passed, otherwise use widget definition defaults. The initial
    // look's footprints decide which shapes are allowed, so an explicit size that misses them grows to the nearest.
    const looks = looksInGridUnits(loaded?.spec.looks);
    const options = effectiveMinSizes(
      { min_size: toGridSize(def.minSize), min_sizes: def.minSizes ? toGridSizes(def.minSizes) : undefined },
      looks,
      initialConfig.look ?? looks?.default,
    );
    const defaultSize = toGridSize(def.defaultSize);
    const target = nearestAllowed(options, grid_w !== undefined ? grid_w : defaultSize.w, grid_h !== undefined ? grid_h : defaultSize.h);
    const w = target.w;
    const h = target.h;
    const floor = loosest(options) ?? { w: 1, h: 1 };
    // Without an explicit position, take the first free spot on the lg grid.
    let x = grid_x ?? 0;
    let y = grid_y ?? 0;
    if (grid_x === undefined || grid_y === undefined) {
      const ex = await rqlite.query('SELECT grid_x, grid_y, grid_w, grid_h FROM widgets WHERE dashboard_id=?', [dashboardId]);
      const spot = findFreeSpot(ex.values.map(([gx, gy, gw, gh]) => ({ x: Number(gx), y: Number(gy), w: Number(gw), h: Number(gh) })), w, h);
      x = spot.x;
      y = spot.y;
    }
    await rqlite.execute("INSERT INTO widgets (id,dashboard_id,widget_type,server_id,title_override,config,grid_x,grid_y,grid_w,grid_h,grid_min_w,grid_min_h,grid_min_sizes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [wid,dashboardId,widget_type,server_id,title_override||null,JSON.stringify(initialConfig),x,y,w,h,floor.w,floor.h,JSON.stringify(options)]);
    const r = await rqlite.query('SELECT * FROM widgets WHERE id=?', [wid]);
    return NextResponse.json({ data: { widget: rowsToObjects(r)[0] } }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ error: { message: String(error) } }, { status: 500 });
  }
}