/**
 * Which widget cameras should be recording on this node right now, read from the database: the camera declarations of the
 * installed packages, the instances' settings, and the data the widgets already collected (`record.when` reads `data.`).
 *
 * A package without a camera costs nothing: the list of camera-capable widget types is cached, and when it is empty no
 * other query runs and no timer, process or file is ever created for it.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { camerasFrom, cameraTarget } from './plan';
import { widgetDataSection } from '@/lib/widgets/runtime/data-section';
import type { CameraTarget } from './recorder';

const ROWS_TTL_MS = 30_000;

const g = globalThis as unknown as { __bosunCameraRows?: { at: number; rows: unknown[] } };

interface DeclaredRow { type: string; spec: unknown; files: unknown; widget_id: unknown; config: unknown; package_id: unknown; server_id: unknown }

async function cameraRows(): Promise<DeclaredRow[]> {
  const hit = g.__bosunCameraRows;
  if (hit && Date.now() - hit.at < ROWS_TTL_MS) return hit.rows as DeclaredRow[];
  const rows = rowsToObjects(await rqlite.query(
    'SELECT c.type AS type, c.package_id AS package_id, c.spec AS spec, p.files AS files, w.id AS widget_id, w.config AS config, w.server_id AS server_id ' +
    'FROM widgets w JOIN custom_widgets c ON c.type = w.widget_type JOIN widget_packages p ON p.id = c.package_id ' +
    'WHERE c.spec IS NOT NULL AND c.enabled = 1 ORDER BY w.id')) as unknown as DeclaredRow[];
  g.__bosunCameraRows = { at: Date.now(), rows };
  return rows;
}

/** Forget the cached list of camera-capable widgets (after a package is installed, changed or removed). */
export function invalidateCameraRows(): void {
  g.__bosunCameraRows = undefined;
}

async function serverFields(serverIds: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!serverIds.length) return out;
  const rows = rowsToObjects(await rqlite.query(
    `SELECT id, name, hostname, platform, os_type, os_version FROM servers WHERE id IN (${serverIds.map(() => '?').join(',')})`, serverIds));
  for (const r of rows) out.set(String(r.id), r);
  return out;
}

/** The stored data sections of these widgets, as `serverId|section` -> parsed data (whatever the collector returned). */
async function dataSections(serverId: string, sections: string[]): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>();
  if (!sections.length) return out;
  const rows = rowsToObjects(await rqlite.query(
    `SELECT section, data FROM host_snapshots WHERE server_id = ? AND section IN (${sections.map(() => '?').join(',')})`, [serverId, ...sections]));
  for (const r of rows) {
    try {
      const parsed = JSON.parse(String(r.data ?? 'null'));
      out.set(String(r.section), parsed && typeof parsed === 'object' && 'data' in (parsed as object) ? (parsed as { data: unknown }).data : parsed);
    } catch { /* an unreadable section is no data */ }
  }
  return out;
}

/**
 * Every camera that should be recording now, one entry per instance (two instances of the same camera resolve to the same
 * key, so the recorder starts one process for both).
 */
export async function loadCameraTargets(): Promise<CameraTarget[]> {
  const rows = await cameraRows();
  if (!rows.length) return [];
  const declared = camerasFrom(rows as never[]);
  if (!declared.length) return [];
  const byServer = new Map<string, typeof rows>();
  for (const row of rows) {
    const id = String(row.server_id ?? '');
    if (!id) continue;
    const list = byServer.get(id) ?? [];
    list.push(row);
    byServer.set(id, list);
  }
  const servers = await serverFields([...byServer.keys()]);
  const targets: CameraTarget[] = [];
  for (const [serverId, serverRows] of byServer) {
    const server = servers.get(serverId);
    if (!server) continue; // the server is gone; clean-up removes its folder
    const mine = declared.filter(d => serverRows.some(r => String(r.type) === d.type && String(r.widget_id ?? '') === String(d.instanceId ?? '')));
    if (!mine.length) continue;
    const sections = [...new Set(mine.map(d => widgetDataSectionOf(d)).filter((s): s is string => !!s))];
    const data = await dataSections(serverId, sections);
    for (const d of mine) {
      const section = widgetDataSectionOf(d);
      // `known: true`: every configured camera is reported, switched off or not, so its history ages out on its own
      // terms instead of losing its folder (the recorder records only the ones whose `record.when` holds).
      const target = cameraTarget(d, { serverId, server, data: section ? data.get(section) : undefined }, { known: true });
      if (target) targets.push(target as CameraTarget);
    }
  }
  return targets;
}

/** The host snapshot section a widget's own data lives in (`pkg:<type>` or `pkg:<type>#<instance>`). */
function widgetDataSectionOf(declared: { type: string; spec: unknown; instanceId?: string | null }): string | null {
  return widgetDataSection(declared.type, declared.spec as never, declared.instanceId ?? undefined) || null;
}
