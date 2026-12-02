/**
 * Generic REST adapter for MCP tools.
 *
 * A tool declares a route + method. This adapter builds a NextRequest for that route with the MCP caller's own
 * Authorization/Cookie headers and invokes the route handler in-process. Everything the route does (authentication,
 * permission checks, resource limits, rate limiting, audit logging, validation) therefore happens exactly once and
 * exactly as it does for a REST client. Nothing is duplicated here.
 */
import { NextRequest } from 'next/server';
import type { ActionContext } from './actions';
import type { CatalogTool, RestQueryParam, ToolResult } from './types';
import { errorResult, fitJsonText, pageValue, textResult, truncate } from './format';
import { permissionErrorFromBody, toolErrorFromBody } from './errors';
import { ROUTE_MODULES } from './rest-routes';

const MAX_BINARY_BYTES = 8 * 1024 * 1024;

/** An object that both awaits like a Promise and exposes its fields (Next 14/15 route handlers use both). */
function thenableParams<T extends Record<string, string>>(obj: T): Promise<T> & T {
  return Object.assign(Promise.resolve(obj), obj);
}

function queryValue(value: unknown, spec: RestQueryParam): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') {
    return value ? spec.trueValue ?? 'true' : spec.falseValue ?? 'false';
  }
  return String(value);
}

function buildQuery(args: Record<string, unknown>, specs: Array<string | RestQueryParam> | undefined, override: Record<string, string> = {}): string {
  if (!specs?.length) return '';
  const params = new URLSearchParams();
  for (const raw of specs) {
    const spec: RestQueryParam = typeof raw === 'string' ? { arg: raw } : raw;
    const value = override[spec.arg] ?? queryValue(args[spec.arg], spec);
    if (value !== null) params.set(spec.param ?? spec.arg, value);
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

function buildPath(route: string, args: Record<string, unknown>, mapping: Record<string, string> | undefined): string {
  return route.replace(/\[([^\]]+)\]/g, (_, param: string) => {
    const argName = mapping?.[param];
    if (!argName) throw new Error(`Tool does not say which argument fills the "${param}" route parameter`);
    const value = args[argName];
    if (typeof value !== 'string' && typeof value !== 'number') throw new Error(`${argName} is required`);
    return encodeURIComponent(String(value));
  });
}

function bodyOf(tool: CatalogTool, args: Record<string, unknown>): Record<string, unknown> | null {
  const spec = tool.rest!;
  const mode = spec.body ?? (spec.method === 'GET' || spec.method === 'DELETE' ? 'none' : 'rest');
  if (mode === 'none') return null;
  if (spec.bodyRoot) {
    const root = args[spec.bodyRoot];
    if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error(`${spec.bodyRoot} must be an object`);
    return root as Record<string, unknown>;
  }
  if (mode === 'all') return { ...args };
  const used = new Set<string>([
    ...Object.values(spec.path ?? {}),
    ...(spec.query ?? []).map(q => (typeof q === 'string' ? q : q.arg)),
    ...(spec.binary ? ['content_base64', 'filename', 'content_type'] : []),
  ]);
  if (!spec.keepConfirm) used.add('confirm');
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (!used.has(k)) out[k] = v;
  return out;
}

function base64Bytes(value: unknown, name: string): Uint8Array {
  if (typeof value !== 'string' || !value) throw new Error(`${name} is required (base64 text)`);
  const buf = Buffer.from(value, 'base64');
  if (!buf.length) throw new Error(`${name} is not valid base64`);
  if (buf.length > MAX_BINARY_BYTES) throw new Error(`${name} is larger than ${MAX_BINARY_BYTES} bytes`);
  return new Uint8Array(buf);
}

async function buildBinaryBody(tool: CatalogTool, args: Record<string, unknown>): Promise<{ body: BodyInit; contentType?: string }> {
  const bytes = base64Bytes(args.content_base64, 'content_base64');
  if (tool.rest!.binary === 'form-file') {
    const form = new FormData();
    const name = typeof args.filename === 'string' && args.filename ? args.filename : 'backup.bin';
    form.set('file', new Blob([bytes as unknown as BlobPart], { type: 'application/octet-stream' }), name);
    if (args.replace !== undefined) form.set('replace', args.replace === true ? 'true' : String(args.replace));
    return { body: form };
  }
  const contentType = typeof args.content_type === 'string' && args.content_type ? args.content_type : 'application/octet-stream';
  return { body: bytes as unknown as BodyInit, contentType };
}

function authHeaders(ctx: ActionContext): Record<string, string> {
  const headers: Record<string, string> = {};
  const authorization = ctx.headers?.get('authorization');
  const cookie = ctx.headers?.get('cookie');
  if (authorization) headers.authorization = authorization;
  if (cookie) headers.cookie = cookie;
  if (ctx.ip) headers['x-forwarded-for'] = ctx.ip;
  return headers;
}

/** A response body that is not JSON (a zip, a sqlite file) becomes base64 text plus its content type. */
async function binaryResult(response: Response): Promise<ReturnType<typeof textResult>> {
  const buf = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get('content-type') || 'application/octet-stream';
  const disposition = response.headers.get('content-disposition') || '';
  const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? null;
  return textResult(
    `Binary response (${contentType}${filename ? `, ${filename}` : ''}), ${buf.length} bytes, base64 below.\n${buf.toString('base64').slice(0, 20_000)}${buf.length > 15_000 ? '\n… (truncated; request a smaller export)' : ''}`,
    { content_type: contentType, filename, bytes: buf.length, content_base64: buf.toString('base64') },
  );
}

export async function callRestTool(
  ctx: ActionContext,
  tool: CatalogTool,
  args: Record<string, unknown>,
  modules: Record<string, () => Promise<Record<string, unknown>>> = ROUTE_MODULES,
): Promise<ToolResult> {
  const spec = tool.rest;
  if (!spec) return errorResult(`Tool ${tool.name} has no route`);

  if (tool.requiresConfirm && args.confirm !== true) {
    return errorResult(`Confirmation required: ${tool.confirmText ?? tool.description} (send confirm: true)`);
  }

  let body: BodyInit | undefined;
  let contentType: string | undefined;
  if (spec.binary && spec.method !== 'GET' && spec.method !== 'DELETE') {
    const built = await buildBinaryBody(tool, args);
    body = built.body;
    contentType = built.contentType;
  } else {
    const json = bodyOf(tool, args);
    if (json !== null) {
      body = JSON.stringify(json);
      contentType = 'application/json';
    }
  }

  // A route that has its own `limit` must return enough rows for the requested page: ask for offset+limit (up to
  // the route's cap) and let pageValue below pick the page out of it.
  const pageOffset = countArg(args.offset, 0) ?? 0;
  const pageLimit = countArg(args.limit, undefined);
  const routeHasLimit = (spec.query ?? []).some(q => (typeof q === 'string' ? q : q.arg) === 'limit');
  const queryOverride: Record<string, string> = spec.paging && routeHasLimit
    ? { limit: String(Math.min(500, pageOffset + (pageLimit ?? 100))) }
    : {};
  const path = `/api/${buildPath(spec.route, args, spec.path)}${buildQuery(args, spec.query, queryOverride)}`;
  const origin = ctx.origin ?? 'http://localhost';
  const headers = authHeaders(ctx);
  if (contentType) headers['content-type'] = contentType;
  const request = new NextRequest(`${origin}${path}`, {
    method: spec.method,
    headers,
    ...(body !== undefined && spec.method !== 'GET' ? { body } : {}),
  });

  const loader = modules[spec.route];
  if (!loader) return errorResult(`No REST route is registered for ${spec.route}`);
  const mod = await loader();
  const handler = mod[spec.method];
  if (typeof handler !== 'function') return errorResult(`The ${spec.method} handler for ${spec.route} is missing`);

  const params = thenableParams(Object.fromEntries(Object.entries(spec.path ?? {}).map(([param, arg]) => [param, String(args[arg] ?? '')])));
  const response: Response = await (handler as (req: NextRequest, ctx: { params: unknown }) => Promise<Response>)(request, { params });

  const responseType = response.headers.get('content-type') || '';
  if (!response.ok) {
    if (responseType.includes('application/json')) {
      const json = await response.json().catch(() => null);
      const error = json && typeof json === 'object' ? (json as { error?: { permission?: unknown } }).error : undefined;
      if (typeof error?.permission === 'string') {
        return permissionErrorFromBody(json, `HTTP ${response.status}`, { permission: error.permission });
      }
      return errorResult(toolErrorFromBody(json, `HTTP ${response.status}`));
    }
    const text = await response.text().catch(() => '');
    return errorResult(truncate(text || `HTTP ${response.status}`, 4000));
  }

  if (!responseType.includes('application/json')) return binaryResult(response);

  const json = await response.json().catch(() => null);
  let structured = json && typeof json === 'object' && !Array.isArray(json)
    ? ('data' in json ? (json as { data?: unknown }).data : json)
    : json;
  if (structured === null || structured === undefined) return textResult('Done.', { data: null });

  // A long list can be paged locally: `offset`/`limit` are tool arguments, not query parameters the route must know.
  let offset = 0;
  let total: number | undefined;
  if (spec.paging) {
    const paged = pageValue(structured, pageOffset, pageLimit);
    structured = paged.value;
    offset = paged.offset;
    total = paged.total;
  }

  const fit = fitJsonText(structured, { offset, ...(total === undefined ? {} : { total }) });
  const value = fit.value;
  return textResult(fit.text, value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { data: value });
}

function countArg(value: unknown, fallback: number | undefined): number | undefined {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : fallback;
}
