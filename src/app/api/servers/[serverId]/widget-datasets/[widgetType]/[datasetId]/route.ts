import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { serverVisible } from '@/lib/permissions/effective';
import { ok, fail, failFrom } from '@/lib/api/response';
import { serverTiming } from '@/lib/api/server-timing';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { loadWidgetSpec, loadDataset, resolveDatasetArgs, RuntimeError } from '@/lib/widgets/runtime/execute';
import { ParamError } from '@/lib/widgets/runtime/command';
import { takeReveal, revealAllowed, sealForViewer, targetName } from '@/lib/widgets/runtime/dataset-secrets';
import { viewDatasetResult } from '@/lib/widgets/runtime/dataset-view';
import { isBootDataset } from '@/lib/widgets/runtime/boot-access';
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
    const found = await findDataset(serverId, widgetType, datasetId, auth, clientIp(request));
    if (found instanceof NextResponse) return timing.apply(found);
    let body: { args?: unknown; fresh?: unknown; widget_id?: unknown };
    try { body = await request.json(); } catch { body = {}; }
    const { args: dsArgs, reveal } = takeReveal(body.args);
    if (reveal && !revealAllowed(found.ds.permission)) return timing.apply(fail('Hidden values cannot be shown for this data', 403, 'REVEAL_NOT_ALLOWED'));
    const values = await resolveDatasetArgs(serverId, found.loaded, datasetId, dsArgs, { instanceId: scopeOf(body.widget_id) });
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
    const found = await findDataset(serverId, widgetType, datasetId, auth, clientIp(request));
    if (found instanceof NextResponse) return timing.apply(found);
    const raw = new URL(request.url).searchParams.get('args');
    let parsed: unknown = {};
    if (raw) {
      try { parsed = JSON.parse(raw); } catch { return timing.apply(fail('args must be JSON', 400, 'INVALID_PARAMS')); }
    }
    const { args: dsArgs, reveal } = takeReveal(parsed);
    if (reveal && !revealAllowed(found.ds.permission)) return timing.apply(fail('Hidden values cannot be shown for this data', 403, 'REVEAL_NOT_ALLOWED'));
    const values = await resolveDatasetArgs(serverId, found.loaded, datasetId, dsArgs, { instanceId: scopeOf(new URL(request.url).searchParams.get('widget_id')) });
    return timing.apply(await respondWithDataset(auth, request, serverId, widgetType, datasetId, found.loaded, found.ds, values, reveal, true, false, timing));
  } catch (error) {
    if (error instanceof CacheMiss) return timing.apply(fail('No stored result', 404, 'NOT_CACHED'));
    return timing.apply(datasetError(error));
  }
}

/**
 * The widget instance a call is about (level 36), or null for "whichever widget of this type has a value". A screen
 * opened from the second widget of a type must read that widget's settings: the arguments a dataset fills from
 * `config.*` are then taken from that one instance, and one that is not on this server is a 404.
 */
function scopeOf(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

async function findDataset(serverId: string, widgetType: string, datasetId: string, auth: AuthUser, ip?: string | null): Promise<NextResponse | { loaded: LoadedWidget; ds: DatasetSpec }> {
  const loaded = await loadWidgetSpec(widgetType);
  const ds = loaded?.spec.datasets?.[datasetId];
  if (!loaded || !ds) return fail('Unknown dataset', 404, 'NOT_FOUND');
  if (!(await serverVisible(auth, serverId))) {
    if (isBootDataset(widgetType, datasetId)) auditBootDataset(auth, serverId, widgetType, datasetId, undefined, 'failure', 'Server not found', ip);
    return fail('Server not found', 404, 'NOT_FOUND');
  }
  return { loaded, ds };
}

/**
 * Every read of the Unraid flash drive is logged: the user, the server, the dataset and the path, never the content.
 * The audit entry is written for a success and for every refusal (blocked file, outside /boot, not Unraid, permission).
 */
function auditBootDataset(
  auth: AuthUser, serverId: string, widgetType: string, datasetId: string, args: Record<string, unknown> | undefined,
  status: 'success' | 'failure', error?: string, ip?: string | null,
): void {
  const path = typeof args?.path === 'string' ? args.path : undefined;
  void logAudit({
    userId: auth.userId, serverId, action: AuditActions.WIDGET_DATASET, status,
    details: JSON.stringify({
      widget: widgetType, dataset: datasetId,
      ...(path ? { path } : {}),
      ...(error ? { error: error.slice(0, 300) } : {}),
    }).slice(0, 900),
    ipAddress: ip ?? undefined,
  });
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
    const r = await loadDataset(serverId, loaded, datasetId, args, { fresh, resolved: true });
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

  const boot = isBootDataset(widgetType, datasetId);
  const ip = clientIp(request) ?? undefined;
  let outcome;
  try {
    outcome = await viewDatasetResult({
      auth, serverId, widgetType, datasetId, loaded, ds, args, reveal,
      // The spec load and the permission checks before the load are database reads.
      load: async () => { timing.mark('db'); return raw(); },
      ip: request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || undefined,
    });
  } catch (error) {
    if (boot) auditBootDataset(auth, serverId, widgetType, datasetId, args, 'failure', error instanceof Error ? error.message : String(error), ip);
    throw error;
  }
  if (!outcome.ok) {
    if (boot) auditBootDataset(auth, serverId, widgetType, datasetId, args, 'failure', outcome.message, ip);
    return fail(outcome.message, outcome.status, outcome.code);
  }
  if (boot) auditBootDataset(auth, serverId, widgetType, datasetId, args, 'success', undefined, ip);
  timing.mark('seal');
  return ok(outcome.result, { headers: { 'Cache-Control': 'no-store' } });
}

function datasetError(error: unknown): NextResponse {
  if (error instanceof ParamError) return fail(error.message, 400, 'INVALID_PARAMS');
  if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
  return failFrom(error);
}
