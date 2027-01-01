import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { serverVisible } from '@/lib/permissions/effective';
import { ok, fail, failFrom } from '@/lib/api/response';
import { serverTiming } from '@/lib/api/server-timing';
import { loadServer, loadWidgetSpec, resolveDatasetArgs, RuntimeError } from '@/lib/widgets/runtime/execute';
import { ParamError } from '@/lib/widgets/runtime/command';
import { takeReveal } from '@/lib/widgets/runtime/dataset-secrets';
import { viewDatasetResult } from '@/lib/widgets/runtime/dataset-view';
import { datasetCacheKey, readStoredDatasets } from '@/lib/widgets/runtime/dataset-cache';

/** One dataset a screen asks for: the alias it is shown under, the dataset id, and the arguments for its script. */
interface StoredEntry { alias: string; dataset: string; args?: unknown; widget_id?: unknown }

/** More than a screen needs; a guard against an oversized request. */
const MAX_ENTRIES = 50;

interface EntryError { message: string; code?: string }

/**
 * The stored copies of several datasets at once: POST /api/servers/:serverId/widget-datasets/:widgetType/stored with
 * { entries: [{ alias, dataset, args }] }. One cache query for all of them, then the same permission, target and row
 * checks and the same sealing as the single dataset GET. A dataset with no stored row is simply left out (the screen
 * loads it live); a dataset the caller may not read comes back in `errors`.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ serverId: string; widgetType: string }> }) {
  const timing = serverTiming();
  const auth = await requireAuth(request);
  timing.mark('auth');
  if (auth instanceof NextResponse) return timing.apply(auth);
  const { serverId, widgetType } = await params;
  try {
    let body: { entries?: unknown };
    try { body = await request.json(); } catch { body = {}; }
    const entries = parseEntries(body.entries);
    if (!entries) return timing.apply(fail('entries must be a list of { alias, dataset, args }', 400, 'INVALID_PARAMS'));

    const loaded = await loadWidgetSpec(widgetType);
    if (!loaded) return timing.apply(fail('Unknown widget type', 404, 'NOT_FOUND'));
    if (!(await serverVisible(auth, serverId))) return timing.apply(fail('Server not found', 404, 'NOT_FOUND'));
    await loadServer(serverId);

    const errors: Record<string, EntryError> = {};
    const wanted: { entry: StoredEntry; args: Record<string, unknown>; key: string }[] = [];
    for (const entry of entries) {
      const ds = loaded.spec.datasets?.[entry.dataset];
      if (!ds) { errors[entry.alias] = { message: 'Unknown dataset', code: 'NOT_FOUND' }; continue; }
      const { args, reveal } = takeReveal(entry.args);
      if (reveal) { errors[entry.alias] = { message: 'A stored copy cannot show hidden values', code: 'NOT_CACHED' }; continue; }
      try {
        // The same resolution the live load does, with the same widget instance: a screen opened from the second widget
        // of a type reads that instance's settings, and finds the copy the live load stored for those values.
        const values = await resolveDatasetArgs(serverId, loaded, entry.dataset, args, { instanceId: scopeOf(entry.widget_id) });
        wanted.push({ entry, args: values, key: datasetCacheKey(serverId, widgetType, entry.dataset, values) });
      } catch (error) {
        errors[entry.alias] = entryError(error);
      }
    }

    const keys = Array.from(new Set(wanted.map(w => w.key)));
    const stored = keys.length ? await readStoredDatasets(keys) : new Map();
    timing.mark('db');

    const datasets: Record<string, unknown> = {};
    for (const w of wanted) {
      const hit = stored.get(w.key);
      if (!hit) continue;
      const ds = loaded.spec.datasets![w.entry.dataset];
      const outcome = await viewDatasetResult({
        auth, serverId, widgetType, datasetId: w.entry.dataset, loaded, ds, args: w.args, reveal: false,
        load: async () => hit,
      });
      if (outcome.ok) datasets[w.entry.alias] = outcome.result;
      else errors[w.entry.alias] = { message: outcome.message, code: outcome.code };
    }
    timing.mark('seal');
    return timing.apply(ok({ datasets, errors }, { headers: { 'Cache-Control': 'no-store' } }));
  } catch (error) {
    return timing.apply(failFrom(error));
  }
}

function parseEntries(raw: unknown): StoredEntry[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_ENTRIES) return null;
  const out: StoredEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const { alias, dataset, args, widget_id } = item as { alias?: unknown; dataset?: unknown; args?: unknown; widget_id?: unknown };
    if (typeof alias !== 'string' || !alias || typeof dataset !== 'string' || !dataset) return null;
    if (widget_id !== undefined && typeof widget_id !== 'string') return null;
    out.push({ alias, dataset, args, ...(widget_id ? { widget_id } : {}) });
  }
  return out;
}

function scopeOf(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function entryError(error: unknown): EntryError {
  if (error instanceof ParamError) return { message: error.message, code: 'INVALID_PARAMS' };
  if (error instanceof RuntimeError) return { message: error.message, code: error.code };
  return { message: error instanceof Error ? error.message : String(error) };
}
