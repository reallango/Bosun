/**
 * What a person may see of one screen dataset result: the same permission, target and per-row checks for a live
 * result and for a stored copy, and the same sealing of secret values. Kept apart from the routes so the single
 * dataset GET and the batch stored GET cannot drift apart.
 */
import type { TokenPayload } from '@/lib/auth/jwt';
import { hasPermission } from '@/lib/permissions/authorize';
import { filterRows, resolveTarget, TargetError, viewFilter } from './resource-check';
import { auditReveal, revealAllowed, sealForViewer, targetName } from './dataset-secrets';
import { extraBootPermissions } from './boot-access';
import type { LoadedSpec } from './execute';
import type { DatasetSpec } from './spec-screens';
import type { StoredDatasetResult } from './dataset-cache';

export type DatasetOutcome =
  | { ok: true; result: StoredDatasetResult }
  | { ok: false; status: number; code?: string; message: string };

const forbidden = (ds: DatasetSpec): DatasetOutcome => forbiddenPermission(ds.permission);

const forbiddenPermission = (permission: string): DatasetOutcome => ({
  ok: false, status: 403, code: 'FORBIDDEN', message: `Not permitted: requires the "${permission}" permission`,
});

/** A boot dataset also needs the ordinary listing/read permission of the operation it replaces. */
async function bootExtrasHeld(auth: TokenPayload, serverId: string, widgetType: string, datasetId: string): Promise<DatasetOutcome | null> {
  for (const permission of extraBootPermissions(widgetType, 'dataset', datasetId)) {
    if (!(await hasPermission(auth, permission, serverId))) return forbiddenPermission(permission);
  }
  return null;
}

export interface ViewDatasetInput {
  auth: TokenPayload;
  serverId: string;
  widgetType: string;
  datasetId: string;
  loaded: LoadedSpec;
  ds: DatasetSpec;
  args: Record<string, unknown>;
  /** Reads the result once the caller's permission has been checked (a live load, or the stored copy). */
  load: () => Promise<StoredDatasetResult>;
  /** Return the real values (already audited) instead of sealing them; only a live load may ask for this. */
  reveal: boolean;
  ip?: string;
}

/** The result as this person may see it, or why they may not. The load runs only after the permission check. */
export async function viewDatasetResult(o: ViewDatasetInput): Promise<DatasetOutcome> {
  const { auth, serverId, widgetType, datasetId, loaded, ds, args, reveal } = o;
  const target = targetName(ds, args);
  const present = async (r: StoredDatasetResult): Promise<DatasetOutcome> => {
    if (!reveal) return { ok: true, result: { ...r, data: sealForViewer(r.data, { serverId, target }) } };
    await auditReveal(auth.userId, serverId, widgetType, datasetId, target, o.ip);
    return { ok: true, result: r };
  };

  if (ds.target) {
    // About one stack/container (inspect, the files of a stack): checked against that one.
    const value = args?.[ds.target.param];
    const kindValue = 'byKind' in ds.target
      ? (args?.[ds.target.byKind] ?? loaded.spec.scripts?.[ds.script]?.params[ds.target.byKind]?.default)
      : undefined;
    let resource;
    try { resource = await resolveTarget(serverId, loaded, ds.target, value, kindValue); } catch (e) {
      if (e instanceof TargetError) return { ok: false, status: e.status, code: e.code, message: e.message };
      throw e;
    }
    if (!(await hasPermission(auth, ds.permission, serverId, resource))) return forbidden(ds);
    const extra = await bootExtrasHeld(auth, serverId, widgetType, datasetId);
    if (extra) return extra;
    return present(await o.load());
  }

  // A list (ds.resources) is filtered for a view limited to some stacks/containers; anything else needs the whole server.
  const view = await viewFilter(auth, ds.permission, serverId, ds.resources);
  if (!view) return forbidden(ds);
  const extra = await bootExtrasHeld(auth, serverId, widgetType, datasetId);
  if (extra) return extra;
  const result = await o.load();
  // Server-wide manage data (a conversion of text the caller pasted): the caller can already do anything there, nothing to seal.
  if (view === 'all' && revealAllowed(ds.permission)) return { ok: true, result };
  return present(view === 'all' ? result : { ...result, data: filterRows(result.data, ds.resources!, view) });
}
