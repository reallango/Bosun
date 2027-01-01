/**
 * The camera of one widget instance, worked out from what the database already holds: the package's validated spec, the
 * script text for the server's OS, the instance's stored settings and the server's own fields. Every route and tool that
 * shows or records a picture starts here, so they all agree on the arguments (which always come from the settings, never
 * from the caller) and on the key that makes two widgets of the same camera share one stream, one recorder and one store.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { loadInstance, loadScriptText, loadWidgetSpec, RuntimeError, type LoadedSpec } from '@/lib/widgets/runtime/execute';
import { platformOrDefault } from '@/lib/os/platforms';
import { findAdapter } from '@/lib/os/registry';
import type { CameraSpec } from '@/lib/widgets/runtime/spec';
import { cameraApplies, cameraArgs, cameraKey, recordSettings } from './settings';
import type { CameraTarget } from './recorder';

export interface ResolvedCamera {
  loaded: LoadedSpec;
  camera: CameraSpec;
  server: { id: string; name: string; hostname: string; platform: string; family: string | null };
  config: Record<string, unknown>;
  instanceId: string | null;
  target: CameraTarget;
}

async function serverRow(serverId: string) {
  const row = rowsToObjects(await rqlite.query('SELECT id, name, hostname, platform FROM servers WHERE id = ?', [serverId]))[0];
  if (!row) return null;
  const platform = platformOrDefault(row.platform);
  return {
    id: String(row.id), name: String(row.name ?? ''), hostname: String(row.hostname ?? ''),
    platform, family: findAdapter(platform)?.family ?? null,
  };
}

/**
 * The widget instance a request means: the one it names, or the first one of that type on that server. A viewer that names
 * no instance still sees the camera the server's widget is set up for, which is what a screen without widget ids wants.
 */
export async function cameraInstance(serverId: string, widgetType: string, widgetId?: string | null) {
  if (widgetId) return loadInstance(serverId, widgetType, widgetId);
  const row = rowsToObjects(await rqlite.query(
    'SELECT id, config FROM widgets WHERE server_id = ? AND widget_type = ? ORDER BY created_at, id LIMIT 1', [serverId, widgetType]))[0];
  if (!row) return null;
  let config: Record<string, unknown> = {};
  try {
    const c = JSON.parse(String(row.config ?? '{}'));
    if (c && typeof c === 'object' && !Array.isArray(c)) config = c as Record<string, unknown>;
  } catch { /* an unreadable setting is no setting */ }
  return { id: String(row.id), config };
}

/** The camera of one widget instance. Throws the answer the route should give when there is none to watch. */
export async function resolveCamera(serverId: string, widgetType: string, widgetId?: string | null): Promise<ResolvedCamera> {
  const loaded = await loadWidgetSpec(widgetType);
  if (!loaded) throw new RuntimeError('Unknown widget type', 404, 'NOT_FOUND');
  const camera = loaded.spec.camera;
  if (!camera) throw new RuntimeError('This widget offers no camera', 404, 'NO_CAMERA');
  const server = await serverRow(serverId);
  if (!server) throw new RuntimeError('Server not found', 404, 'NOT_FOUND');
  const instance = await cameraInstance(serverId, widgetType, widgetId);
  if (!instance) throw new RuntimeError('This widget is not on this server', 404, 'NOT_FOUND');
  if (!cameraApplies(camera, instance.config, server)) {
    throw new RuntimeError('The camera of this widget is switched off', 409, 'CAMERA_OFF');
  }
  const script = loaded.spec.scripts?.[camera.script];
  if (!script) throw new RuntimeError('This camera names no script', 409, 'NO_CAMERA');
  const text = await loadScriptText(loaded.packageId, script, server.platform as never).catch(() => null);
  if (!text) throw new RuntimeError('This camera is not available on that host', 409, 'PLATFORM_UNSUPPORTED');
  const args = cameraArgs(camera.args, script.params as never, instance.config);
  const target: CameraTarget = {
    serverId,
    widgetType,
    instanceId: instance.id,
    packageId: loaded.packageId,
    scriptId: camera.script,
    as: script.as,
    texts: { [server.platform]: text },
    params: script.params,
    args,
    settings: recordSettings(camera.record, { config: instance.config }),
    record: false,
    permission: camera.permission,
    status: camera.status ?? null,
    key: cameraKey({ serverId, widgetType, args }),
  };
  return { loaded, camera, server, config: instance.config, instanceId: instance.id, target };
}

/** The camera's own permission for this server, with the resource scope of the server. */
export function cameraPermission(camera: CameraSpec): string {
  return camera.permission;
}
