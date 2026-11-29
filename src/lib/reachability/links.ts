/** Where a gate notice should take the reader: the gate list of this widget on this server. */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import type { ReachabilitySettings } from '@/lib/widgets/runtime/spec-reachability';

export async function gateLink(serverId: string, widgetType: string, settings?: ReachabilitySettings): Promise<string> {
  if (!settings) return `/servers/${encodeURIComponent(serverId)}`;
  try {
    const rows = rowsToObjects(await rqlite.query(
      'SELECT id FROM widgets WHERE server_id = ? AND widget_type = ? ORDER BY id LIMIT 1', [serverId, widgetType],
    ));
    const widgetId = rows[0]?.id;
    if (widgetId) {
      return `/widgets/${encodeURIComponent(String(widgetId))}/${encodeURIComponent(settings.screen)}?tab=${encodeURIComponent(settings.tab)}`;
    }
  } catch {
    // A notice must still have a destination when the widget lookup fails.
  }
  return `/servers/${encodeURIComponent(serverId)}`;
}
