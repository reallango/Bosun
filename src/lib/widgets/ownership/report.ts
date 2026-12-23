/**
 * The ownership report: the rows `owned_objects` holds for one server, for the widget's Ownership tab and the REST/MCP
 * dataset route. Read-only, and never consulted for an authorization decision (the labels on the Docker objects are).
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';

export interface OwnedObject {
  id: string; kind: string; name: string; owner: string | null; owner_name: string | null;
  instance: string | null; status: string; image: string | null; stack: string | null;
  privileged: boolean; risky: boolean; docker_id: string | null; first_seen: string | null;
  last_seen: string | null; missing_scans: number; note: string | null; suggestion: unknown;
  orphan: boolean; infrastructure: boolean;
}

const COLUMNS = 'id, kind, name, owner, owner_name, instance, status, image, stack, privileged, risky, docker_id, first_seen, last_seen, missing_scans, note, suggestion, orphan';

/** A row the Ownership tab hides by default: an unowned object that is Bosun or the agent infrastructure, not a user's. */
const INFRASTRUCTURE_RE = /^(bosun|openhands|claude-box|poller|docker-socket-proxy)(?:[-_.]|$)/i;

/** One filter value: empty or `-` means "any". A value is matched exactly; `unowned`, `conflict`, `tampered` are statuses. */
function filterValue(v: unknown): string | null {
  const t = typeof v === 'string' ? v.trim() : '';
  return t && t !== '-' && t !== 'all' ? t : null;
}

export async function loadOwnedObjects(serverId: string, values: Record<string, unknown> = {}): Promise<OwnedObject[]> {
  const where = ['server_id = ?'];
  const params: unknown[] = [serverId];
  const status = filterValue(values.status);
  if (status) { where.push('status = ?'); params.push(status); }
  const owner = filterValue(values.owner);
  if (owner) { where.push('owner = ?'); params.push(owner); }
  const instance = filterValue(values.instance);
  if (instance) { where.push('instance = ?'); params.push(instance); }
  const kind = filterValue(values.kind);
  if (kind) { where.push('kind = ?'); params.push(kind); }
  const r = await rqlite.query(
    `SELECT ${COLUMNS} FROM owned_objects WHERE ${where.join(' AND ')} ORDER BY kind, name, id LIMIT 5000`,
    params, { level: 'none' });
  const hideInfrastructure = values.hide_infra === true || values.hide_infra === 'true';
  return rowsToObjects(r).map((row) => {
    let suggestion: unknown = null;
    if (typeof row.suggestion === 'string' && row.suggestion) {
      try { suggestion = JSON.parse(row.suggestion); } catch { suggestion = null; }
    }
    return {
      id: String(row.id), kind: String(row.kind), name: String(row.name ?? ''),
      owner: row.owner == null ? null : String(row.owner),
      owner_name: row.owner_name == null ? null : String(row.owner_name),
      instance: row.instance == null ? null : String(row.instance),
      status: String(row.status), image: row.image == null ? null : String(row.image),
      stack: row.stack == null ? null : String(row.stack),
      privileged: Number(row.privileged) === 1, risky: Number(row.risky) === 1,
      docker_id: row.docker_id == null ? null : String(row.docker_id),
      first_seen: row.first_seen == null ? null : String(row.first_seen),
      last_seen: row.last_seen == null ? null : String(row.last_seen),
      missing_scans: Number(row.missing_scans) || 0,
      note: row.note == null ? null : String(row.note),
      suggestion,
      orphan: Number(row.orphan) === 1,
      infrastructure: ['unowned', 'gone'].includes(String(row.status)) && INFRASTRUCTURE_RE.test(String(row.name ?? '')),
    };
  }).filter(row => !hideInfrastructure || !row.infrastructure);
}

/** Clear the re-attach suggestion of one row. Returns false when the row has none (or is not on this server). */
export async function clearOwnershipSuggestion(serverId: string, id: string): Promise<boolean> {
  const r = await rqlite.execute(
    'UPDATE owned_objects SET suggestion = NULL WHERE server_id = ? AND id = ? AND suggestion IS NOT NULL',
    [serverId, id]);
  return (r.rows_affected ?? 0) > 0;
}
