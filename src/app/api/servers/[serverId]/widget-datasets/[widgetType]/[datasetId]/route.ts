import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { serverVisible } from '@/lib/permissions/effective';
import { ok, fail, failFrom } from '@/lib/api/response';
import { loadWidgetSpec, loadDataset, RuntimeError } from '@/lib/widgets/runtime/execute';
import { ParamError } from '@/lib/widgets/runtime/command';
import { validateParamValues } from '@/lib/widgets/runtime/script-run';
import { filterRows, resolveTarget, TargetError, viewFilter } from '@/lib/widgets/runtime/resource-check';
import { auditReveal, revealAllowed, sealForViewer, takeReveal, targetName } from '@/lib/widgets/runtime/dataset-secrets';
import { datasetCacheKey, readStoredDataset, storeDataset } from '@/lib/widgets/runtime/dataset-cache';
import type { DatasetSpec } from '@/lib/widgets/runtime/spec-screens';

type AuthUser = Exclude<Awaited<ReturnType<typeof requireAuth>>, NextResponse>;
type LoadedWidget = NonNullable<Awaited<ReturnType<typeof loadWidgetSpec>>>;

class CacheMiss extends Error {}

/**
 * Load one dataset of a package widget: POST /api/servers/:serverId/widget-datasets/:widgetType/:datasetId with { args: {...} }.
 * A dataset is a read-only script the package declares for its screens (a list of images, the settings of one container). The
 * permission the package names for it is required, and the arguments are validated against the script's declaration.
 * Secret-looking values come back sealed; `reveal_secrets: true` in args returns them (not for view-only datasets; audited).
 *
 * GET with ?args=<JSON> returns the last successful result for the same arguments, with its collection time. The stored
 * copy is sealed; it goes through the same permission, target and row filters as a live load, and a reveal always falls
 * back to a live POST so it is audited. A screen shows it while the live POST runs.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ serverId: string; widgetType: string; datasetId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, widgetType, datasetId } = await params;
  try {
    const found = await findDataset(serverId, widgetType, datasetId, auth);
    if (found instanceof NextResponse) return found;
    let body: { args?: unknown };
    try { body = await request.json(); } catch { body = {}; }
    const { args: dsArgs, reveal } = takeReveal(body.args);
    if (reveal && !revealAllowed(found.ds.permission)) return fail('Hidden values cannot be shown for this data', 403, 'REVEAL_NOT_ALLOWED');
    const values = validateArgs(found, dsArgs);
    return await respondWithDataset(auth, request, serverId, widgetType, datasetId, found.loaded, found.ds, values, reveal, false);
  } catch (error) {
    return datasetError(error);
  }
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ serverId: string; widgetType: string; datasetId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, widgetType, datasetId } = await params;
  try {
    const found = await findDataset(serverId, widgetType, datasetId, auth);
    if (found instanceof NextResponse) return found;
    const raw = new URL(request.url).searchParams.get('args');
    let parsed: unknown = {};
    if (raw) {
      try { parsed = JSON.parse(raw); } catch { return fail('args must be JSON', 400, 'INVALID_PARAMS'); }
    }
    const { args: dsArgs, reveal } = takeReveal(parsed);
    if (reveal && !revealAllowed(found.ds.permission)) return fail('Hidden values cannot be shown for this data', 403, 'REVEAL_NOT_ALLOWED');
    const values = validateArgs(found, dsArgs);
    return await respondWithDataset(auth, request, serverId, widgetType, datasetId, found.loaded, found.ds, values, reveal, true);
  } catch (error) {
    if (error instanceof CacheMiss) return fail('No stored result', 404, 'NOT_CACHED');
    return datasetError(error);
  }
}

async function findDataset(serverId: string, widgetType: string, datasetId: string, auth: AuthUser): Promise<NextResponse | { loaded: LoadedWidget; ds: DatasetSpec }> {
  const loaded = await loadWidgetSpec(widgetType);
  const ds = loaded?.spec.datasets?.[datasetId];
  if (!loaded || !ds) return fail('Unknown dataset', 404, 'NOT_FOUND');
  if (!(await serverVisible(auth, serverId))) return fail('Server not found', 404, 'NOT_FOUND');
  return { loaded, ds };
}

function validateArgs(found: { loaded: LoadedWidget; ds: DatasetSpec }, raw: unknown): Record<string, unknown> {
  const script = found.loaded.spec.scripts?.[found.ds.script];
  if (!script) throw new RuntimeError('Unknown dataset', 404, 'NOT_FOUND');
  return validateParamValues(script.params, raw) as Record<string, unknown>;
}

async function respondWithDataset(
  auth: AuthUser, request: NextRequest, serverId: string, widgetType: string, datasetId: string,
  loaded: LoadedWidget, ds: DatasetSpec, args: Record<string, unknown>, reveal: boolean, cached: boolean,
): Promise<NextResponse> {
  const target = targetName(ds, args);
  const present = async (r: { data: unknown; collectedAt: string }) => {
    if (!reveal) return { ...r, data: sealForViewer(r.data, { serverId, target }) };
    await auditReveal(auth.userId, serverId, widgetType, datasetId, target, request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || undefined);
    return r;
  };
  const raw = async (): Promise<{ data: unknown; collectedAt: string }> => {
    if (cached) {
      // A reveal must do a live load so its audit entry is written; a stored copy is always sealed.
      if (reveal) throw new CacheMiss();
      const hit = await readStoredDataset(datasetCacheKey(serverId, widgetType, datasetId, args));
      if (!hit) throw new CacheMiss();
      return hit;
    }
    const r = await loadDataset(serverId, loaded, datasetId, args);
    // Store the sealed copy, never the raw one: a secret value must not reach the cache, an export or a backup.
    // Sealing is per server and target, not per person, so one stored copy is safe to share.
    if ((ds as DatasetSpec & { sensitive?: unknown }).sensitive !== true) {
      await storeDataset({
        serverId, widgetType, datasetId, args,
        data: sealForViewer(r.data, { serverId, target }),
        collectedAt: r.collectedAt,
      }).catch(err => console.warn('Could not store screen dataset result:', err));
    }
    return r;
  };

  if (ds.target) {
    // About one stack/container (inspect, the files of a stack): checked against that one.
    const value = args?.[ds.target.param];
    const kindValue = 'byKind' in ds.target
      ? (args?.[ds.target.byKind] ?? loaded.spec.scripts?.[ds.script]?.params[ds.target.byKind]?.default)
      : undefined;
    let resource;
    try { resource = await resolveTarget(serverId, loaded, ds.target, value, kindValue); } catch (e) {
      if (e instanceof TargetError) return fail(e.message, e.status, e.code);
      throw e;
    }
    const denied = await requirePermission(auth, ds.permission, serverId, resource);
    if (denied) return denied;
    return ok(await present(await raw()), { headers: { 'Cache-Control': 'no-store' } });
  }

  // A list (ds.resources) is filtered for a view limited to some stacks/containers; anything else needs the whole server.
  const view = await viewFilter(auth, ds.permission, serverId, ds.resources);
  if (!view) return (await requirePermission(auth, ds.permission, serverId))!;
  const r = await raw();
  // Server-wide manage data (a conversion of text the caller pasted): the caller can already do anything there, nothing to seal.
  if (view === 'all' && revealAllowed(ds.permission)) return ok(r, { headers: { 'Cache-Control': 'no-store' } });
  return ok(await present(view === 'all' ? r : { ...r, data: filterRows(r.data, ds.resources!, view) }), { headers: { 'Cache-Control': 'no-store' } });
}

function datasetError(error: unknown): NextResponse {
  if (error instanceof ParamError) return fail(error.message, 400, 'INVALID_PARAMS');
  if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
  return failFrom(error);
}
