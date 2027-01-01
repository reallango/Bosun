/** Route one MCP tool call to its implementation. */
import { loadDataset, loadWidgetSpec } from '@/lib/widgets/runtime/execute';
import { serverVisible } from '@/lib/permissions/effective';
import { requirePermission } from '@/lib/permissions/authorize';
import { filterRows, resolveTarget, viewFilter } from '@/lib/widgets/runtime/resource-check';
import { auditReveal, sealForViewer } from '@/lib/widgets/runtime/dataset-secrets';
import { runWidgetAction } from '@/lib/widgets/runtime/run-action';
import { openTerminalAction } from '@/lib/widgets/runtime/terminal-action';
import { consumeActionRateLimit } from '@/lib/utils/rate-limiter';
import { logAudit } from '@/lib/audit/logger';
import { resolveCamera } from '@/lib/widgets/camera/from-spec';
import { historyOf, keptPicture, latestPicture, takePicture } from '@/lib/widgets/camera/pictures';
import { callCameraTool, type CameraDeps } from './camera';
import type { CatalogTool, ToolResult } from './types';
import { callWidgetAction, callWidgetDataset, type ActionContext, type WidgetDeps } from './actions';
import { callCoreTool } from './core';
import { callHostTool } from './host-tools';
import { callRestTool } from './rest';
import { errorResult } from './format';

export const defaultWidgetDeps: WidgetDeps = {
  loadWidgetSpec,
  serverVisible,
  requirePermission,
  viewFilter,
  loadDataset,
  filterRows,
  sealForViewer,
  auditReveal,
  resolveTarget,
  runWidgetAction,
  openTerminalAction,
  consumeActionRateLimit,
};

/** Everything the camera picture tool needs, wired to the real store, host and audit log. */
export const defaultCameraDeps: CameraDeps = {
  serverVisible,
  requirePermission: (auth, permission, serverId) => requirePermission(auth, permission, serverId),
  resolveCamera: (serverId, widgetType, widgetId) => resolveCamera(serverId, widgetType, widgetId),
  latest: (target) => latestPicture(target as never),
  take: (target) => takePicture(target as never),
  kept: (target) => historyOf(target as never),
  keptPicture: (target, id) => keptPicture(target as never, id),
  loadDataset: (serverId, loaded, datasetId, args) => loadDataset(serverId, loaded, datasetId, args),
  audit: async (entry) => { await logAudit(entry); },
};

export async function callBosunTool(
  ctx: ActionContext, tool: CatalogTool, args: Record<string, unknown>, deps: WidgetDeps = defaultWidgetDeps,
): Promise<ToolResult> {
  if (tool.kind === 'blocked') return errorResult(tool.blockedReason ?? 'This widget is unavailable on this node.');
  if (tool.kind === 'dataset') return callWidgetDataset(ctx, tool, args, deps);
  if (tool.kind === 'action') return callWidgetAction(ctx, tool, args, deps);
  if (tool.kind === 'camera') return callCameraTool({ auth: ctx.auth, ...(ctx.ip ? { ip: ctx.ip } : {}) }, tool, args, defaultCameraDeps);
  if (tool.kind === 'host') return callHostTool(ctx, tool, args);
  if (tool.kind === 'rest') return callRestTool(ctx, tool, args);
  return callCoreTool(ctx, tool, args);
}
