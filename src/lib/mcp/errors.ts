/** Turn the REST API's error bodies into MCP tool errors, keeping the access-request hint. */
import { requestableGrantResource, type ResourceContext } from '@/lib/permissions/evaluate';
import type { ToolResult } from './types';
import { errorResult } from './format';

export interface RestError {
  message?: string;
  code?: string;
  permission?: string;
  resource?: unknown;
  request?: { endpoint?: string; body?: unknown };
}

export interface PermissionErrorContext {
  permission?: string;
  permissionLabel?: string;
  serverId?: string;
  resource?: { kind: string; name: string } | null;
  /** Widget action tools can offer a one-time run as well as a grant. */
  widgetType?: string;
  actionId?: string;
  params?: Record<string, unknown>;
}

function restError(body: unknown): RestError | undefined {
  return body && typeof body === 'object' ? (body as { error?: RestError }).error : undefined;
}

/** `access_request` only accepts stack/container limits; a VM or other target becomes a server-wide grant. */
function sanitizeGrantBody(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const body = value as Record<string, unknown>;
  if (!('resource' in body)) return value;
  const { resource, ...rest } = body;
  const limit = resource && typeof resource === 'object'
    ? requestableGrantResource(resource as ResourceContext)
    : null;
  return { ...rest, ...(limit ? { resource: limit } : {}) };
}

function sanitizeRestError(error: RestError): RestError {
  const { resource, ...rest } = error;
  const limit = resource && typeof resource === 'object' ? requestableGrantResource(resource as ResourceContext) : null;
  return {
    ...rest,
    ...(limit ? { resource: limit } : {}),
    ...(error.request?.body === undefined
      ? error.request ? { request: error.request } : {}
      : { request: { ...error.request, body: sanitizeGrantBody(error.request.body) } }),
  };
}

/**
 * A structured "you do not hold this permission" tool error: names the permission and gives the exact
 * `access_request` call (a grant, or for an action also a one-time run) and the `access_request_wait` follow-up.
 */
export function permissionErrorFromBody(body: unknown, fallback: string, ctx: PermissionErrorContext = {}): ToolResult {
  const error = restError(body);
  const requestBody = error?.request?.body && typeof error.request.body === 'object'
    && typeof (error.request.body as Record<string, unknown>).permission === 'string'
    ? sanitizeGrantBody(error.request.body) as Record<string, unknown>
    : undefined;
  const permission = (typeof requestBody?.permission === 'string' ? requestBody.permission : undefined)
    ?? error?.permission
    ?? ctx.permission;
  const label = ctx.permissionLabel ?? permission ?? 'this permission';
  const serverId = ctx.serverId
    ?? (typeof requestBody?.server_id === 'string' ? requestBody.server_id : undefined);
  const resource = ctx.resource
    ?? (error?.resource && typeof error.resource === 'object' ? error.resource as { kind: string; name: string } : null);
  const limit = requestableGrantResource(resource);
  const grant = requestBody ?? {
    kind: 'grant',
    ...(permission ? { permission } : {}),
    ...(serverId ? { server_id: serverId } : {}),
    ...(limit ? { resource: limit } : {}),
    reason: '<why>',
  };
  const oneTime = ctx.widgetType && ctx.actionId
    ? {
      kind: 'one_time',
      ...(serverId ? { server_id: serverId } : {}),
      widget_type: ctx.widgetType,
      action_id: ctx.actionId,
      params: ctx.params ?? {},
      reason: '<why>',
    }
    : null;
  const text = [
    error?.message || fallback,
    permission ? `You do not hold "${label}" (${permission}).` : 'You do not hold the permission this needs.',
    `Call access_request with ${JSON.stringify(grant)}${oneTime ? `, or for a single run ${JSON.stringify(oneTime)}` : ''}, then access_request_wait with the returned request id. The same body works with ${error?.request?.endpoint ?? 'POST /api/access-requests'}.`,
  ].join('\n');
  const safeError = error ? sanitizeRestError(error) : undefined;
  return errorResult(text, {
    ...(safeError ? { error: safeError } : {}),
    permission: permission ?? null,
    permission_label: label,
    server_id: serverId ?? null,
    access_request: grant,
    ...(oneTime ? { one_time_request: oneTime } : {}),
  });
}

export async function permissionErrorFromResponse(response: Response, fallback: string, ctx: PermissionErrorContext = {}): Promise<ToolResult> {
  try {
    return permissionErrorFromBody(await response.json(), fallback, ctx);
  } catch {
    return permissionErrorFromBody(null, fallback, ctx);
  }
}

export function toolErrorFromBody(body: unknown, fallback: string): string {
  const error = body && typeof body === 'object' ? (body as { error?: RestError }).error : undefined;
  const message = error?.message || fallback;
  if (!error?.request) return message;
  const endpoint = error.request.endpoint || 'POST /api/access-requests';
  const requestBody = error.request.body === undefined ? '' : `\n${JSON.stringify(sanitizeGrantBody(error.request.body))}`;
  return `${message}\nTo request access, ${endpoint} with:${requestBody}`;
}

/** The same, for a NextResponse/Response returned by requirePermission or a route helper. */
export async function toolErrorFromResponse(response: Response, fallback: string): Promise<string> {
  try {
    return toolErrorFromBody(await response.json(), fallback);
  } catch {
    return fallback;
  }
}

/** A thrown error as a short tool error (no stack, no request headers). */
export function errorText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && code ? `${error.message} (${code})` : error.message;
  }
  return String(error);
}
