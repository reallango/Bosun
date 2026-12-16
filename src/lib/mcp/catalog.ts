/** Build the MCP tool catalog for one caller: core tools plus every installed widget tool, marking the ones not yet held. */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { CATALOG, type PermissionDef } from '@/lib/permissions/catalog';
import { effectiveGrants } from '@/lib/permissions/effective';
import { explicitlyDenied, grantsAllow, type Grant, type ServerContext } from '@/lib/permissions/evaluate';
import { allServerContexts, registeredPermissionDefs } from '@/lib/permissions/store';
import { loadWidgetSpec } from '@/lib/widgets/runtime/execute';
import { widgetTypeApiProblem } from '@/lib/widgets/package-api-level';
import type { TokenPayload } from '@/lib/auth/jwt';
import { buildWidgetTools, coreTools, type BlockedWidgetSource, type CanUse, type ToolAccess, type ToolUse, type WidgetToolSource } from './tools';
import { restTools } from './rest-tools';
import { hostTools } from './host-tools';
import { buildCatalog, type McpToolCatalog } from './types';

async function loadWidgetSources(): Promise<{ sources: WidgetToolSource[]; blocked: BlockedWidgetSource[] }> {
  const rows = rowsToObjects(await rqlite.query(
    'SELECT type, display_name FROM custom_widgets WHERE package_id IS NOT NULL AND spec IS NOT NULL AND enabled = 1 ORDER BY display_name',
  ));
  const defs = [...CATALOG, ...(await registeredPermissionDefs())];
  const permissionLabels = Object.fromEntries(defs.map(d => [d.id, d.label]));
  const permissionRisks = Object.fromEntries(defs.map(d => [d.id, d.risk])) as Record<string, 'low' | 'medium' | 'high'>;
  const sources: WidgetToolSource[] = [];
  const blocked: BlockedWidgetSource[] = [];
  for (const row of rows) {
    const type = String(row.type);
    const loaded = await loadWidgetSpec(type).catch(() => null);
    if (!loaded) {
      // Not silently gone: a package that needs a newer Bosun here keeps a tool that says so (see package-api-level.ts).
      const reason = await widgetTypeApiProblem(type).catch(() => null);
      if (reason) blocked.push({ type, displayName: String(row.display_name || type), reason });
      continue;
    }
    sources.push({
      type: loaded.type,
      displayName: String(row.display_name || type),
      packageId: loaded.packageId,
      spec: loaded.spec,
      permissionLabels,
      permissionRisks,
    });
  }
  return { sources, blocked };
}

/**
 * What the caller may do with one widget permission: whether it is held on at least one visible server, and whether
 * an explicit deny hides it on every visible server. A dataset or action that can be limited to a stack/container also
 * counts as held when the caller holds a limited grant; one that needs the whole server does not.
 */
export function widgetAccess(
  grants: readonly Grant[],
  servers: readonly ServerContext[],
  extra: readonly PermissionDef[],
  permission: string,
  use: ToolUse,
): ToolAccess {
  let held = false;
  let visible = 0;
  let deniedEverywhere = true;
  for (const server of servers) {
    if (!grantsAllow(grants, 'servers.view', server, extra)) continue;
    visible++;
    if (!held) {
      if (grantsAllow(grants, permission, server, extra)) held = true;
      // A grant limited to one stack/container still makes the tool usable there; a whole-server deny still wins.
      else if (!use.wholeServerOnly && grantsAllow(grants, permission, server, extra, { anyResource: true })) held = true;
    }
    if (deniedEverywhere && !explicitlyDenied(grants, permission, server, extra)) deniedEverywhere = false;
  }
  return { held, denied: visible > 0 && deniedEverywhere };
}

async function permissionChecker(auth: TokenPayload): Promise<CanUse> {
  const extra = await registeredPermissionDefs();
  if (auth.role === 'admin') {
    const explicit = new Set([...CATALOG, ...extra].filter(d => d.defaultLevel === 'explicit').map(d => d.id));
    if (!explicit.size) return () => ({ held: true, denied: false });
    const grants = await effectiveGrants(auth, extra, true);
    const servers = await allServerContexts();
    const check = (permission: string, use: ToolUse) => widgetAccess(grants, servers, [...CATALOG, ...extra], permission, use);
    return (permission, use) => explicit.has(permission) ? check(permission, use) : { held: true, denied: false };
  }
  const grants = await effectiveGrants(auth, extra, true);
  const servers = await allServerContexts();
  return (permission, use) => widgetAccess(grants, servers, [...CATALOG, ...extra], permission, use);
}

export async function loadToolCatalog(auth: TokenPayload): Promise<McpToolCatalog> {
  const [widgets, canUse] = await Promise.all([loadWidgetSources(), permissionChecker(auth)]);
  return buildCatalog([
    ...coreTools(),
    ...hostTools(),
    ...restTools(),
    ...buildWidgetTools(widgets.sources, canUse, widgets.blocked),
  ]);
}
