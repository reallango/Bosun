/**
 * Run generated widget tools through the same library functions as the REST widget routes: the dataset loader and
 * runWidgetAction, with the same permission, target, confirmation, rate-limit and audit behaviour.
 */
import type { NextResponse } from 'next/server';
import type { TokenPayload } from '@/lib/auth/jwt';
import type { LoadedSpec } from '@/lib/widgets/runtime/execute';
import { fillTemplate, type ActionSpec } from '@/lib/widgets/runtime/spec';
import type { ResourceContext } from '@/lib/permissions/evaluate';
import type { ActionBody } from '@/lib/widgets/runtime/run-action';
import type { ResourceFields, ResourceTarget } from '@/lib/widgets/runtime/resources';
import type { CatalogTool, ToolResult } from './types';
import { errorResult, formatData, textResult, truncate } from './format';
import { errorText, permissionErrorFromResponse, toolErrorFromBody } from './errors';
import { revealAllowed, takeReveal, targetName } from '@/lib/widgets/runtime/dataset-secrets';
import { resolveActionAccess } from '@/lib/widgets/runtime/own-mode';

export interface WidgetDeps {
  loadWidgetSpec(type: string): Promise<LoadedSpec | null>;
  serverVisible(auth: TokenPayload, serverId: string): Promise<boolean>;
  requirePermission(auth: TokenPayload, permission: string, serverId?: string | null, resource?: ResourceContext | null): Promise<NextResponse | null>;
  viewFilter(auth: TokenPayload, permission: string, serverId: string, fields: ResourceFields | undefined): Promise<'all' | ((r: ResourceContext) => boolean) | null>;
  loadDataset(serverId: string, loaded: LoadedSpec, datasetId: string, rawArgs: unknown, opts?: { instanceId?: string | null }): Promise<{ data: unknown; collectedAt: string }>;
  filterRows(data: unknown, fields: ResourceFields, allow: 'all' | ((r: ResourceContext) => boolean)): unknown;
  resolveTarget(serverId: string, loaded: LoadedSpec, target: ResourceTarget, value: unknown, kindValue?: unknown): Promise<ResourceContext>;
  runWidgetAction(auth: TokenPayload, serverId: string, loaded: LoadedSpec, action: ActionSpec, body: ActionBody, opts?: { ip?: string; ownMode?: boolean }): Promise<NextResponse>;
  openTerminalAction(auth: TokenPayload, serverId: string, loaded: LoadedSpec, action: ActionSpec, ref: unknown): Promise<NextResponse>;
  consumeActionRateLimit(userId: string): { allowed: boolean };
  /** Seal the secrets in data shown to the caller (dataset-secrets). */
  sealForViewer<T>(data: T, scope: { serverId: string; target: string }): T;
  auditReveal(userId: string, serverId: string, widgetType: string, datasetId: string, target: string, ip?: string): Promise<void>;
}

export interface ActionContext {
  auth: TokenPayload;
  ip?: string;
  /** The MCP request's own headers: the REST adapter forwards only Authorization and Cookie. */
  headers?: Headers;
  /** Origin to build the internal REST request URL with. */
  origin?: string;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

/** The same confirmation rule as the REST action route: a confirmed action needs `confirm: true`. */
export function confirmProblem(action: Pick<ActionSpec, 'confirm'> & Partial<Pick<ActionSpec, 'kind' | 'power'>>, confirm: unknown, context?: unknown): string | null {
  if (!action.confirm && action.kind !== 'power') return null;
  if (confirm === true) return null;
  if (!action.confirm) {
    return `Confirmation required: ${action.power === 'shutdown' ? 'Shut down' : 'Restart'} the server? Running services are interrupted and this action is logged. (send confirm: true)`;
  }
  // Titles and text are templates such as "Stop stack {name}?"; fill them from the call's arguments.
  const title = fillTemplate(action.confirm.title, context ?? {});
  const detail = action.confirm.text ? ` — ${fillTemplate(action.confirm.text, context ?? {})}` : '';
  return `Confirmation required: ${title}${detail} (send confirm: true)`;
}

function actionBody(action: ActionSpec, args: Record<string, unknown>): ActionBody {
  if (action.kind === 'terminal') return { ref: args.ref };
  const params: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'server_id' || k === 'confirm' || k === 'widget_id' || k === 'instance_id') continue;
    // A busy-guard override is a person's decision in the web UI, never an MCP argument: it would otherwise become a
    // package parameter. It is not advertised in the tool schema either.
    if (k === 'override_busy' || k === 'override_text') continue;
    params[k] = v;
  }
  return {
    params,
    confirm: args.confirm,
    ...(typeof args.widget_id === 'string' ? { widgetId: args.widget_id } : {}),
    ...(args.instance_id !== undefined ? { instance_id: args.instance_id } : {}),
  };
}

async function responseResult(response: NextResponse, fallback: string): Promise<ToolResult> {
  let body: unknown = null;
  try { body = await response.json(); } catch { /* not JSON */ }
  if (!response.ok) {
    const error = body && typeof body === 'object' ? (body as { error?: Record<string, unknown> }).error : undefined;
    return errorResult(toolErrorFromBody(body, fallback), error ? { error } : undefined);
  }
  return textResult(fallback, body && typeof body === 'object' ? body as Record<string, unknown> : { body });
}

export async function callWidgetDataset(
  ctx: ActionContext, tool: CatalogTool, args: Record<string, unknown>, deps: WidgetDeps,
): Promise<ToolResult> {
  const serverId = requiredString(args.server_id, 'server_id');
  const loaded = await deps.loadWidgetSpec(tool.widgetType!);
  if (!loaded) return errorResult(`Widget "${tool.widgetType}" is no longer installed.`);
  const datasetId = tool.datasetId!;
  const ds = loaded.spec.datasets?.[datasetId];
  if (!ds) return errorResult(`Dataset "${datasetId}" is no longer available on ${tool.widgetType}.`);
  if (!(await deps.serverVisible(ctx.auth, serverId))) return errorResult(`Server not found: ${serverId}`);

  const { args: rawArgs, reveal } = takeReveal(args);
  // Level 36: the widget instance whose settings fill the arguments this call leaves out. It is a scope, never a value.
  const instanceId = typeof rawArgs.widget_id === 'string' && rawArgs.widget_id.trim() ? rawArgs.widget_id.trim() : null;
  delete rawArgs.server_id;
  delete rawArgs.widget_id;
  if (reveal && !revealAllowed(ds.permission)) return errorResult('Hidden values cannot be shown for this dataset: it needs more than a view permission.');


  const load = (values: Record<string, unknown>) => (instanceId
    ? deps.loadDataset(serverId, loaded, datasetId, values, { instanceId })
    : deps.loadDataset(serverId, loaded, datasetId, values));
  let result: { data: unknown; collectedAt: string };
  let plain = false;
  if (ds.target) {
    const resource = await deps.resolveTarget(serverId, loaded, ds.target, rawArgs[ds.target.param], 'byKind' in ds.target ? (rawArgs[ds.target.byKind] ?? loaded.spec.scripts?.[ds.script]?.params[ds.target.byKind]?.default) : undefined);
    const denied = await deps.requirePermission(ctx.auth, ds.permission, serverId, resource);
    if (denied) return permissionErrorFromResponse(denied, 'Not permitted', {
      permission: ds.permission, permissionLabel: tool.permissionLabel, serverId,
      resource: { kind: resource.kind, name: resource.name },
    });
    result = await load(rawArgs);
  } else {
    const view = await deps.viewFilter(ctx.auth, ds.permission, serverId, ds.resources);
    if (!view) {
      const denied = await deps.requirePermission(ctx.auth, ds.permission, serverId);
      return denied
        ? permissionErrorFromResponse(denied, 'Not permitted', { permission: ds.permission, permissionLabel: tool.permissionLabel, serverId })
        : errorResult('Not permitted');
    }
    result = await load(rawArgs);
    if (view !== 'all') result = { ...result, data: deps.filterRows(result.data, ds.resources!, view) };
    // Server-wide manage data: the caller can already do anything there, nothing to seal.
    plain = view === 'all' && revealAllowed(ds.permission);
  }
  const target = targetName(ds, rawArgs);
  if (reveal) await deps.auditReveal(ctx.auth.userId, serverId, tool.widgetType!, datasetId, target, ctx.ip);
  else if (!plain) result = { ...result, data: deps.sealForViewer(result.data, { serverId, target }) };

  const formatted = formatData(result.data);
  const header = [
    `Dataset "${datasetId}" of ${tool.widgetDisplayName ?? tool.widgetType} on ${serverId}`,
    result.collectedAt ? `Collected: ${result.collectedAt}` : undefined,
  ].filter(Boolean).join('\n');
  return textResult(`${header}\n\n${formatted.text}`, {
    widget_type: tool.widgetType,
    dataset: datasetId,
    server_id: serverId,
    collected_at: result.collectedAt,
    data: formatted.structured,
    truncated: formatted.truncated,
    ...(formatted.total !== null ? { total: formatted.total } : {}),
  });
}

export async function callWidgetAction(
  ctx: ActionContext, tool: CatalogTool, args: Record<string, unknown>, deps: WidgetDeps,
): Promise<ToolResult> {
  const serverId = requiredString(args.server_id, 'server_id');
  const loaded = await deps.loadWidgetSpec(tool.widgetType!);
  if (!loaded) return errorResult(`Widget "${tool.widgetType}" is no longer installed.`);
  const action = loaded.spec.actions.find(a => a.id === tool.actionId);
  if (!action) return errorResult(`Action "${tool.actionId}" is no longer available on ${tool.widgetType}.`);
  if (!(await deps.serverVisible(ctx.auth, serverId))) return errorResult(`Server not found: ${serverId}`);

  const body = actionBody(action, args);
  const params = body.params as Record<string, unknown> | undefined;
  const runnableOnce = action.kind === 'script' || action.kind === 'command';
  const permissionContext = {
    permission: action.permission,
    permissionLabel: tool.permissionLabel,
    serverId,
    ...(runnableOnce ? { widgetType: tool.widgetType, actionId: action.id } : {}),
    params,
  };
  const check = (permission: string, resource?: ResourceContext) => deps.requirePermission(ctx.auth, permission, serverId, resource);
  let ownMode = false;
  if (action.target) {
    const value = action.kind === 'terminal' ? body.ref : params?.[action.target.param];
    const resource = await deps.resolveTarget(serverId, loaded, action.target, value, 'byKind' in action.target ? (params?.[action.target.byKind] ?? action.params[action.target.byKind]?.default) : undefined);
    const access = await resolveActionAccess(action, check, resource);
    if (!access.ok) {
      if (access.unavailable) return errorResult(access.unavailable);
      return permissionErrorFromResponse(access.denied as Response, 'Not permitted', {
        ...permissionContext, resource: { kind: resource.kind, name: resource.name },
      });
    }
    ownMode = access.ownMode;
  } else {
    const access = await resolveActionAccess(action, check);
    if (!access.ok) {
      if (access.unavailable) return errorResult(access.unavailable);
      return permissionErrorFromResponse(access.denied as Response, 'Not permitted', permissionContext);
    }
    ownMode = access.ownMode;
  }

  if (action.kind === 'screen') return errorResult('This action only opens a screen in the web UI.');
  if (action.kind === 'terminal') {
    const response = await deps.openTerminalAction(ctx.auth, serverId, loaded, action, body.ref);
    const result = await responseResult(response, `${action.label}: terminal token`);
    if (!result.isError && response.ok) {
      const data = result.structuredContent?.data as Record<string, unknown> | undefined;
      const token = typeof data?.token === 'string' ? data.token : '';
      const path = typeof data?.path === 'string' ? data.path : '/ws/api-terminal';
      const expires = data?.expiresInSec !== undefined ? ` (expires in ${data.expiresInSec}s)` : '';
      return textResult(`${action.label}: connect to ${path}?token=${token}${expires}. This token is for a browser WebSocket; MCP clients cannot use it. Use terminal_open with container for an interactive shell.`, result.structuredContent);
    }
    return result;
  }

  const confirm = confirmProblem(action, body.confirm, body.params);
  if (confirm) return errorResult(confirm);

  if (!deps.consumeActionRateLimit(ctx.auth.userId).allowed) return errorResult('Too many actions, slow down (RATE_LIMITED).');

  const response = await deps.runWidgetAction(ctx.auth, serverId, loaded, action, body, { ip: ctx.ip, ownMode });
  let json: unknown = null;
  try { json = await response.json(); } catch { /* not JSON */ }
  if (!response.ok) {
    const error = json && typeof json === 'object' ? (json as { error?: Record<string, unknown> }).error : undefined;
    const text = toolErrorFromBody(json, `Action failed (HTTP ${response.status})`);
    // The busy guard's two answers are worth naming: an agent must not retry them as a transient failure.
    const code = typeof error?.code === 'string' ? error.code : '';
    return errorResult(/^HOST_BUSY/.test(code) ? `${text} (${code})` : text, error ? { error } : undefined);
  }
  const data: Record<string, unknown> = json && typeof json === 'object' && 'data' in json
    ? (json as { data?: Record<string, unknown> }).data ?? {}
    : {};
  if (data.display && typeof data.display === 'object') {
    const d = data.display as { sessionId?: unknown; url?: unknown; expiresInSec?: unknown; warning?: unknown };
    const sessionId = typeof d.sessionId === 'string' ? d.sessionId : '';
    const warning = typeof d.warning === 'string' && d.warning ? `\nWarning: ${d.warning}` : '';
    return textResult(
      `Display session created: ${sessionId}. Use display_screenshot with session_id="${sessionId}"${typeof d.expiresInSec === 'number' ? ` (it expires in ${d.expiresInSec}s to connect)` : ''}.${warning}`,
      data,
    );
  }
  if (typeof data.jobId === 'string') {
    return textResult(
      `Job started: ${data.jobId} (${String(data.status ?? 'running')}).\nUse job_wait with job_id="${data.jobId}" to wait for it.`,
      { ...data, job_id: data.jobId },
    );
  }
  const lines: string[] = [];
  if (typeof data.message === 'string' && data.message) lines.push(data.message);
  lines.push(data.success === true ? 'Success.' : data.success === false ? 'Failed.' : 'Done.');
  if (data.exitCode !== undefined) lines.push(`Exit code: ${String(data.exitCode)}`);
  if (data.timedOut === true) lines.push('Timed out.');
  if (typeof data.output === 'string' && data.output) lines.push(`Output:\n${truncate(data.output, 4000)}`);
  if (typeof data.error === 'string' && data.error) lines.push(`Error:\n${truncate(data.error, 2000)}`);
  return textResult(lines.join('\n'), data);
}

export { errorText };
