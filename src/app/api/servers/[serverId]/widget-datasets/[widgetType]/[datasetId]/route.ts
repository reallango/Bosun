import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { serverVisible } from '@/lib/permissions/effective';
import { ok, fail, failFrom } from '@/lib/api/response';
import { serverTiming } from '@/lib/api/server-timing';
import { loadWidgetSpec, loadDataset, RuntimeError } from '@/lib/widgets/runtime/execute';
import { ParamError } from '@/lib/widgets/runtime/command';
import { validateParamValues } from '@/lib/widgets/runtime/script-run';
import { takeReveal, revealAllowed, sealForViewer, targetName } from '@/lib/widgets/runtime/dataset-secrets';
import { viewDatasetResult } from '@/lib/widgets/runtime/dataset-view';
import { datasetCacheKey, readStoredDataset, storeDataset, type StoredDatasetResult } from '@/lib/widgets/runtime/dataset-cache';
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
  const timing = serverTiming();
  const auth = await requireAuth(request);
  timing.mark('auth');
  if (auth instanceof NextResponse) return timing.apply(auth);
  const { serverId, widgetType, datasetId } = await params;
  try {
    const found = await findDataset(serverId, widgetType, datasetId, auth);
    if (found instanceof NextResponse) return timing.apply(found);
    let body: { args?: unknown; fresh?: unknown };
    try { body = await request.json(); } catch { body = {}; }
    const { args: dsArgs, reveal } = takeReveal(body.args);
    if (reveal && !revealAllowed(found.ds.permission)) return timing.apply(fail('Hidden values cannot be shown for this data', 403, 'REVEAL_NOT_ALLOWED'));
    const values = validateArgs(found, dsArgs);
    return timing.apply(await respondWithDataset(auth, request, serverId, widgetType, datasetId, found.loaded, found.ds, values, reveal, false, body.fresh === true, timing));
  } catch (error) {
    return timing.apply(datasetError(error));
  }
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ serverId: string; widgetType: string; datasetId: string }> }) {
  const timing = serverTiming();
  const auth = await requireAuth(request);
  timing.mark('auth');
  if (auth instanceof NextResponse) return timing.apply(auth);
  const { serverId, widgetType, datasetId } = await params;
  try {
    const found = await findDataset(serverId, widgetType, datasetId, auth);
    if (found instanceof NextResponse) return timing.apply(found);
    const raw = new URL(request.url).searchParams.get('args');
    let parsed: unknown = {};
    if (raw) {
      try { parsed = JSON.parse(raw); } catch { return timing.apply(fail('args must be JSON', 400, 'INVALID_PARAMS')); }
    }
    const { args: dsArgs, reveal } = takeReveal(parsed);
    if (reveal && !revealAllowed(found.ds.permission)) return timing.apply(fail('Hidden values cannot be shown for this data', 403, 'REVEAL_NOT_ALLOWED'));
    const values = validateArgs(found, dsArgs);
    return timing.apply(await respondWithDataset(auth, request, serverId, widgetType, datasetId, found.loaded, found.ds, values, reveal, true, false, timing));
  } catch (error) {
    if (error instanceof CacheMiss) return timing.apply(fail('No stored result', 404, 'NOT_CACHED'));
    return timing.apply(datasetError(error));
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
  loaded: LoadedWidget, ds: DatasetSpec, args: Record<string, unknown>, reveal: boolean, cached: boolean, fresh: boolean,
  timing: ReturnType<typeof serverTiming>,
): Promise<NextResponse> {
  const target = targetName(ds, args);
  const raw = async (): Promise<StoredDatasetResult> => {
    if (cached) {
      // A reveal must do a live load so its audit entry is written; a stored copy is always sealed.
      if (reveal) throw new CacheMiss();
      const hit = await readStoredDataset(datasetCacheKey(serverId, widgetType, datasetId, args));
      timing.mark('db');
      if (!hit) throw new CacheMiss();
      return hit;
    }
    const r = await loadDataset(serverId, loaded, datasetId, args, { fresh });
    // A live load collects from the host (SSH); it is not a database read.
    timing.mark('host');
    // Store the sealed copy, never the raw one: a secret value must not reach the cache, an export or a backup.
    // Sealing is per server and target, not per person, so one stored copy is safe to share.
    if ((ds as DatasetSpec & { sensitive?: unknown }).sensitive !== true) {
      await storeDataset({
        serverId, widgetType, datasetId, args,
        data: sealForViewer(r.data, { serverId, target }),
        collectedAt: r.collectedAt,
      }).catch(err => console.warn('Could not store screen dataset result:', err));
      timing.mark('db');
    }
    return r;
  };

  const outcome = await viewDatasetResult({
    auth, serverId, widgetType, datasetId, loaded, ds, args, reveal,
    // The spec load and the permission checks before the load are database reads.
    load: async () => { timing.mark('db'); return raw(); },
    ip: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || undefined,
  });
  if (!outcome.ok) return fail(outcome.message, outcome.status, outcome.code);
  timing.mark('seal');
  return ok(outcome.result, { headers: { 'Cache-Control': 'no-store' } });
}

function datasetError(error: unknown): NextResponse {
  if (error instanceof ParamError) return fail(error.message, 400, 'INVALID_PARAMS');
  if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
  return failFrom(error);
}
