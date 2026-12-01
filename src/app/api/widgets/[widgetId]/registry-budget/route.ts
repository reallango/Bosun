import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { ok, fail, failFrom } from '@/lib/api/response';
import { rqlite } from '@/lib/db/rqlite-client';
import { createRegistryBudget } from '@/lib/collect/registry-budget';
import { loadWidgetSpec } from '@/lib/widgets/runtime/execute';

/**
 * The read-only Docker Hub budget of the widget's package: one row per registry and login with what this cluster spent
 * in the current window, the share Bosun allows itself (one third of the last known limit), the last rate-limit headers
 * seen and when the window resets. GET /api/widgets/:widgetType/registry-budget?server_id=...
 */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ widgetId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { widgetId } = await params;
  try {
    const serverId = new URL(request.url).searchParams.get('server_id');
    if (!serverId) return fail('server_id is required', 400, 'INVALID_PARAMS');
    const loaded = await loadWidgetSpec(widgetId);
    if (!loaded) return fail(`Unknown widget type: ${widgetId}`, 400, 'INVALID_WIDGET');
    const denied = await requirePermission(auth, loaded.spec.data.permission, serverId);
    if (denied) return denied;

    const budget = createRegistryBudget({ query: rqlite.query.bind(rqlite), execute: rqlite.execute.bind(rqlite) });
    const registries = await budget.status() as Array<{ registry: string; login: string }>;

    const names = new Map<string, string>();
    const creds = await rqlite.query("SELECT id, name FROM widget_credentials WHERE package_id = ? AND kind = 'registry'", [loaded.packageId]);
    for (const [id, name] of creds.values ?? []) names.set(String(id), String(name));
    // A row whose login no longer exists (an old delete, or one that raced the budget cleanup) would show a raw id.
    return ok({
      registries: registries
        .filter(r => r.login === 'anonymous' || names.has(r.login))
        .map(r => ({ ...r, loginName: r.login === 'anonymous' ? 'anonymous' : names.get(r.login) ?? r.login })),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failFrom(error);
  }
}
