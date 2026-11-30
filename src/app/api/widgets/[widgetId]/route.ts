import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { serverTiming } from '@/lib/api/server-timing';
import { widgetVisible } from '@/lib/widgets/visibility';
import { denyGuardedConfigChange } from '@/lib/widgets/config-guard-http';
import { resolveWidgetDefinition } from '@/components/widgets/registry-loader';
import { visibleWidgets } from '@/lib/widgets/visibility';

export async function GET(request: NextRequest, { params }: { params: Promise<{ widgetId: string }> }) {
  const timing = serverTiming();
  const auth = await requireAuth(request);
  timing.mark('auth');
  if (auth instanceof NextResponse) return timing.apply(auth);
  const { widgetId } = await params;
  try {
    // A local read: this is what the page needs to render, so it must not wait on a leader round trip.
    const r = await rqlite.query('SELECT * FROM widgets WHERE id=?', [widgetId], { level: 'none' });
    timing.mark('db');
    const widgets = rowsToObjects(r);
    if (!widgets.length) {
      return timing.apply(NextResponse.json({ error: { message: 'Widget not found' } }, { status: 404 }));
    }
    // A widget of a server this caller may not see does not exist for them.
    if ((await visibleWidgets(auth, widgets as unknown as { widget_type: string; server_id: string }[])).length === 0) {
      return timing.apply(NextResponse.json({ error: { message: 'Widget not found' } }, { status: 404 }));
    }
    return timing.apply(NextResponse.json({ data: { widget: widgets[0] } }));
  } catch (error) {
    return timing.apply(NextResponse.json({ error: { message: String(error) } }, { status: 500 }));
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ widgetId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = await requirePermission(auth, 'dashboards.edit');
  if (roleError) return roleError;
  const { widgetId } = await params;
  // A widget of a server this caller may not see does not exist for them.
  if (!(await widgetVisible(auth, widgetId))) return NextResponse.json({ error: { message: 'Widget not found' } }, { status: 404 });
  try {
    const { config, title_override, grid_x, grid_y, grid_w, grid_h } = await request.json();
    const u: string[]=[]; const v: any[]=[];
    if (config!==undefined) {
      const cur = rowsToObjects(await rqlite.query('SELECT server_id, widget_type, config FROM widgets WHERE id=?', [widgetId]))[0];
      if (!cur) return NextResponse.json({ error: { message: 'Widget not found' } }, { status: 404 });
      let existing: unknown = {};
      try { existing = JSON.parse(String(cur.config || '{}')); } catch { existing = {}; }
      const def = await resolveWidgetDefinition(String(cur.widget_type));
      const guardDenied = await denyGuardedConfigChange(auth, String(cur.server_id), def?.configSchema, existing, config, true);
      if (guardDenied) return guardDenied;
      u.push('config=?'); v.push(JSON.stringify(config));
    }
    if (title_override!==undefined) { u.push('title_override=?'); v.push(title_override); }
    if (grid_x!==undefined) { u.push('grid_x=?'); v.push(Math.max(0, Math.round(Number(grid_x) || 0))); }
    if (grid_y!==undefined) { u.push('grid_y=?'); v.push(Math.max(0, Math.round(Number(grid_y) || 0))); }
    if (grid_w!==undefined) { u.push('grid_w=?'); v.push(Math.max(1, Math.min(96, Math.round(Number(grid_w) || 8)))); }
    if (grid_h!==undefined) { u.push('grid_h=?'); v.push(Math.max(1, Math.min(96, Math.round(Number(grid_h) || 6)))); }
    if (!u.length) return NextResponse.json({ error: { message: 'Nothing to update' } }, { status: 400 });
    u.push('updated_at=CURRENT_TIMESTAMP'); v.push(widgetId);
    await rqlite.execute(`UPDATE widgets SET ${u.join(',')} WHERE id=?`, v);
    const r = await rqlite.query('SELECT * FROM widgets WHERE id=?', [widgetId]);
    return NextResponse.json({ data: { widget: rowsToObjects(r)[0] } });
  } catch (error) {
    return NextResponse.json({ error: { message: String(error) } }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ widgetId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = await requirePermission(auth, 'dashboards.edit');
  if (roleError) return roleError;
  const { widgetId } = await params;
  // A widget of a server this caller may not see does not exist for them.
  if (!(await widgetVisible(auth, widgetId))) return NextResponse.json({ error: { message: 'Widget not found' } }, { status: 404 });
  try {
    const existing = await rqlite.query('SELECT id FROM widgets WHERE id=?', [widgetId]);
    const existingWidgets = rowsToObjects(existing);
    if (!existingWidgets.length) {
      return NextResponse.json({ error: { message: 'Widget not found' } }, { status: 404 });
    }
    await rqlite.execute('DELETE FROM widgets WHERE id=?', [widgetId]);
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: { message: String(error) } }, { status: 500 });
  }
}