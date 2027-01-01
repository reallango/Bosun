/**
 * REST/MCP parity: every route+method an API key can call must have an MCP tool, unless it is in
 * `parity.allow.json` with a reason. `parity.test.ts` walks `src/app/api` and enforces this.
 *
 * The mapping is declared on the tools themselves (`routes: ['GET servers/[serverId]', ...]`), so adding a REST route
 * without a tool fails the test instead of silently widening the gap.
 */
import { coreTools } from './tools';
import { hostTools } from './host-tools';
import { restTools } from './rest-tools';
import allowJson from './parity.allow.json';
import type { CatalogTool } from './types';

export interface AllowEntry {
  route: string;
  reason: string;
  note?: string;
}

export const VALID_ALLOW_REASONS = new Set([
  'browser-only auth flow',
  'ws-token',
  'mcp endpoint',
  'covered by another tool',
  'proxy catch-all',
  // The route refuses every API key (requireUserSession): no MCP tool could ever succeed.
  'never for API keys',
]);

/**
 * Routes covered by generated widget tools rather than one declared tool per route: the tool name depends on the
 * installed package and is built at runtime.
 */
export const WIDGET_ROUTE_COVERAGE = [
  'GET servers/[serverId]/widget-data/[widgetType]',
  'POST servers/[serverId]/widget-datasets/[widgetType]/[datasetId]',
  'POST servers/[serverId]/widget-datasets/[widgetType]/stored',
  'POST servers/[serverId]/widget-actions/[widgetType]/[actionId]',
  'GET servers/[serverId]/widget-camera/[widgetType]/latest',
  'GET servers/[serverId]/widget-camera/[widgetType]/history',
  'GET servers/[serverId]/widget-camera/[widgetType]/history/[id]',
];

/**
 * Routes that are deliberately API only: a widget stream action moves a file's bytes, and an MCP tool result must not
 * carry a file. They are not gaps in parity, so they are named here with that reason instead of the allow list.
 */
export const API_ONLY_ROUTE_COVERAGE = [
  'GET servers/[serverId]/widget-streams/[widgetType]/[actionId]',
  'PUT servers/[serverId]/widget-streams/[widgetType]/[actionId]',
  // A live view is an endless stream of pictures that only a browser can show; the camera picture tool is the MCP side.
  'GET servers/[serverId]/widget-camera/[widgetType]/live',
];

export function allowList(): AllowEntry[] {
  return (allowJson as { routes: AllowEntry[] }).routes;
}

/** Core, host and REST tools. Widget tools are generated from installed packages at runtime. */
export function allDeclaredTools(): CatalogTool[] {
  return [...coreTools(), ...hostTools(), ...restTools()];
}

/** route+method -> names of the tools that cover it. */
export function mappedRoutes(tools: CatalogTool[] = allDeclaredTools()): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const tool of tools) {
    for (const route of tool.routes ?? []) {
      const names = out.get(route) ?? [];
      names.push(tool.name);
      out.set(route, names);
    }
  }
  for (const route of WIDGET_ROUTE_COVERAGE) {
    const names = out.get(route) ?? [];
    names.push('generated widget tool');
    out.set(route, names);
  }
  for (const route of API_ONLY_ROUTE_COVERAGE) {
    const names = out.get(route) ?? [];
    names.push('api only (no MCP tool)');
    out.set(route, names);
  }
  return out;
}

export interface ParityReport {
  /** Actual route+method pairs with neither a tool nor an allow-list entry. */
  missing: string[];
  /** Tool route declarations that do not match a real route. */
  unknownToolRoutes: string[];
  /** Allow-list entries that do not match a real route. */
  unknownAllowRoutes: string[];
  /** Allow-list entries with a reason outside VALID_ALLOW_REASONS. */
  invalidReasons: string[];
  /** Tool names declared twice. */
  duplicateToolNames: string[];
  /** Tools with no description or no input schema. */
  incompleteTools: string[];
  /** A route+method covered by more than one declared tool (allowed, reported for clarity). */
  sharedRoutes: Record<string, string[]>;
}

/**
 * Arguments a route handler enforces itself, found statically so a tool schema cannot forget them: a query parameter
 * read from `searchParams.get(...)` and then rejected by `if (!x) return 4xx`, and a JSON body field destructured from
 * `request.json()` and rejected the same way. This is how a tool such as `widget_instances_list` advertised no required
 * argument while the route answered "type is required".
 */
export interface RouteRequiredArgs {
  /** Query parameter names the route rejects when missing. */
  query: string[];
  /** Body field names the route rejects when missing. */
  body: string[];
}

function rejectsWhenMissing(source: string, from: number, variable: string): boolean {
  const window = source.slice(from, from + 2000);
  const condition = new RegExp(`!\\s*${variable}\\b`);
  for (const match of Array.from(window.matchAll(/if\s*\(([^)]*)\)/g))) {
    if (!condition.test(match[1])) continue;
    const block = window.slice(match.index, match.index + 400);
    if (/required|status:\s*4\d\d/i.test(block)) return true;
  }
  return false;
}

export function routeRequiredArgs(source: string): RouteRequiredArgs {
  const query: string[] = [];
  for (const match of Array.from(source.matchAll(/(?:const|let|var)\s+(\w+)\s*=[^;\n]*?\.get\(\s*['"]([\w-]+)['"]\s*\)/g))) {
    const [whole, variable, param] = match;
    if (rejectsWhenMissing(source, match.index + whole.length, variable) && !query.includes(param)) query.push(param);
  }

  const body: string[] = [];
  for (const match of Array.from(source.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:await\s+)?(?:request|req)\.json\(\)/g))) {
    const names = match[1].split(',').map((part: string) => part.split('=')[0].split(':').pop()!.trim()).filter(Boolean);
    for (const name of names) {
      if (rejectsWhenMissing(source, match.index + match[0].length, name) && !body.includes(name)) body.push(name);
    }
  }
  return { query, body };
}

/** Compare the real routes with the declared tools and allow-list. Pure: the caller supplies the real route list. */
export function checkParity(actualRoutes: string[], tools: CatalogTool[] = allDeclaredTools()): ParityReport {
  const mapped = mappedRoutes(tools);
  const allowed = new Map(allowList().map(e => [e.route, e]));
  const actual = new Set(actualRoutes);
  const missing = actualRoutes.filter(r => !mapped.has(r) && !allowed.has(r));
  const unknownToolRoutes = Array.from(mapped.keys()).filter(r => !actual.has(r));
  const unknownAllowRoutes = Array.from(allowed.keys()).filter(r => !actual.has(r));
  const invalidReasons = allowList().filter(e => !VALID_ALLOW_REASONS.has(e.reason)).map(e => `${e.route}: ${e.reason}`);
  const seen = new Set<string>();
  const duplicateToolNames: string[] = [];
  for (const t of tools) {
    if (seen.has(t.name)) duplicateToolNames.push(t.name);
    seen.add(t.name);
  }
  const incompleteTools = tools
    .filter(t => !t.description?.trim() || !t.inputSchema || t.inputSchema.type !== 'object')
    .map(t => t.name);
  const sharedRoutes = Object.fromEntries(Array.from(mapped.entries()).filter(([, names]) => names.length > 1));
  return { missing, unknownToolRoutes, unknownAllowRoutes, invalidReasons, duplicateToolNames, incompleteTools, sharedRoutes };
}
