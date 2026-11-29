/** Which rollout steps are restarting right now, shared by the update status and the cluster banner. */
import { rqlite } from '@/lib/db/rqlite-client';

export const ROLLOUT_PROGRESS_STALE_MS = 15 * 60_000;

export interface RolloutProgress {
  status?: string;
  started_at?: string;
  /** Written on every step change; older records only have started_at. */
  updated_at?: string;
  steps?: { node?: string; status?: string }[];
}

/**
 * Node ids a fresh, running rollout is replacing. A finished record or one that has not moved for 15 minutes is
 * ignored, so a stale record can never hide a node that is really offline.
 */
export function activeUpdatingNodes(rollout: RolloutProgress | null | undefined, now = Date.now()): string[] {
  if (!rollout || rollout.status !== 'running') return [];
  const at = Date.parse(rollout.updated_at || rollout.started_at || '');
  if (!Number.isFinite(at) || now - at > ROLLOUT_PROGRESS_STALE_MS) return [];
  const nodes = (rollout.steps ?? [])
    .filter(s => (s.status === 'running' || s.status === 'restarting') && typeof s.node === 'string' && s.node)
    .map(s => s.node as string);
  return Array.from(new Set(nodes));
}

/** The same, read from the shared `update.rollout` record (used where importing the rollout engine would be heavy). */
export async function readActiveUpdatingNodes(now = Date.now()): Promise<string[]> {
  try {
    const r = await rqlite.query("SELECT value FROM app_config WHERE key = 'update.rollout'");
    const raw = r.values?.[0]?.[0];
    if (!raw) return [];
    return activeUpdatingNodes(JSON.parse(String(raw)) as RolloutProgress, now);
  } catch {
    return [];
  }
}
