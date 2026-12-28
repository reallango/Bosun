import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { allowList, checkParity, mappedRoutes, routeRequiredArgs, VALID_ALLOW_REASONS, allDeclaredTools } from './parity';

const API_DIR = path.resolve(__dirname, '../../app/api');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'] as const;

function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...routeFiles(full));
    else if (entry.name === 'route.ts') out.push(full);
  }
  return out;
}

/** Exported HTTP handlers in one route file. */
function exportedMethods(source: string): string[] {
  const re = new RegExp(`^export\\s+(?:async\\s+)?(?:function|const)\\s+(${METHODS.join('|')})\\b`, 'gm');
  return Array.from(source.matchAll(re)).map(m => m[1]);
}

/** One handler's source, so a check does not read another method's validations in the same file. */
function methodSource(source: string, method: string): string {
  const starts = Array.from(source.matchAll(new RegExp(`^export\\s+(?:async\\s+)?(?:function|const)\\s+(${METHODS.join('|')})\\b`, 'gm')));
  const index = starts.findIndex(m => m[1] === method);
  if (index === -1) return '';
  const from = starts[index].index!;
  const to = index + 1 < starts.length ? starts[index + 1].index! : source.length;
  return source.slice(from, to);
}

/** Every real route+method, e.g. "GET servers/[serverId]". */
function actualRoutes(): string[] {
  const out: string[] = [];
  for (const file of routeFiles(API_DIR).sort()) {
    const route = path.relative(API_DIR, file).replace(/\\/g, '/').replace(/\/route\.ts$/, '');
    const source = fs.readFileSync(file, 'utf8');
    for (const method of exportedMethods(source)) out.push(`${method} ${route}`);
  }
  return out;
}

/** The source of each real route file, keyed by route (e.g. "widgets/instances"). */
function routeSources(): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of routeFiles(API_DIR)) {
    const route = path.relative(API_DIR, file).replace(/\\/g, '/').replace(/\/route\.ts$/, '');
    out.set(route, fs.readFileSync(file, 'utf8'));
  }
  return out;
}

describe('MCP parity with the REST API', () => {
  const actual = actualRoutes();

  it('finds the REST routes it is meant to check', () => {
    expect(actual.length).toBeGreaterThan(100);
    expect(actual).toContain('GET servers/[serverId]');
    expect(actual).toContain('POST servers/[serverId]/power');
  });

  it('has a tool or an allow-listed reason for every route+method', () => {
    const report = checkParity(actual);
    expect(report.missing, `Add a tool (declaring routes) or an allow-list entry for:\n${report.missing.join('\n')}`).toEqual([]);
  });

  it('does not declare tools for routes that no longer exist', () => {
    expect(checkParity(actual).unknownToolRoutes).toEqual([]);
  });

  it('does not keep stale allow-list entries', () => {
    expect(checkParity(actual).unknownAllowRoutes).toEqual([]);
  });

  it('only uses valid allow-list reasons, and keeps the list short', () => {
    const entries = allowList();
    // 51 before OIDC: its three browser-only auth routes and two admin-only settings routes are allow-listed;
    // 56 before standing grants, whose three admin-only routes no API key can call.
    expect(entries.length).toBeLessThan(62);
    expect(checkParity(actual).invalidReasons).toEqual([]);
    for (const e of entries) expect(VALID_ALLOW_REASONS.has(e.reason), `${e.route}: ${e.reason}`).toBe(true);
  });

  it('gives every tool a unique name, a description and an object input schema', () => {
    const report = checkParity(actual);
    expect(report.duplicateToolNames).toEqual([]);
    expect(report.incompleteTools).toEqual([]);
  });

  it('maps the exec and terminal routes to the host tools', () => {
    const mapped = mappedRoutes();
    expect(mapped.get('POST servers/[serverId]/exec')).toContain('server_command');
    expect(mapped.get('POST servers/[serverId]/shell/exec')).toContain('server_command');
    expect(mapped.get('POST servers/[serverId]/terminal')).toContain('terminal_open');
  });

  it('covers widget data, datasets and actions through generated tools', () => {
    const mapped = mappedRoutes();
    for (const route of [
      'GET servers/[serverId]/widget-data/[widgetType]',
      'POST servers/[serverId]/widget-datasets/[widgetType]/[datasetId]',
      'POST servers/[serverId]/widget-actions/[widgetType]/[actionId]',
    ]) expect(mapped.get(route)).toContain('generated widget tool');
  });

  it('registers a route loader for every REST-backed tool', () => {
    const source = fs.readFileSync(path.resolve(__dirname, 'rest-routes.ts'), 'utf8');
    const registered = new Set(
      Array.from(source.matchAll(/^\s*"([^"]+)":\s*\(\)\s*=>\s*import\(/gm)).map(m => m[1]),
    );
    const used = new Set(allDeclaredTools().filter(t => t.rest).map(t => t.rest!.route));
    const missing = Array.from(used).filter(route => !registered.has(route));
    expect(missing, `Add a loader to rest-routes.ts for:\n${missing.join('\n')}`).toEqual([]);
  });

  it('marks every argument the route itself requires as required in the tool schema', () => {
    const sources = routeSources();
    const problems: string[] = [];
    for (const tool of allDeclaredTools()) {
      if (!tool.rest) continue;
      const required = new Set(tool.inputSchema.required ?? []);
      for (const arg of Object.values(tool.rest.path ?? {})) {
        if (!required.has(arg)) problems.push(`${tool.name}: path argument "${arg}" is not required`);
      }
      const source = sources.get(tool.rest.route) ?? '';
      const declared = routeRequiredArgs(methodSource(source, tool.rest.method));
      for (const param of declared.query) {
        const spec = (tool.rest.query ?? []).map(q => (typeof q === 'string' ? { arg: q } : q))
          .find(q => (q.param ?? q.arg) === param);
        const arg = spec?.arg ?? param;
        if (!required.has(arg)) problems.push(`${tool.name}: query "${param}" is required by GET/POST ${tool.rest.route} but not in the schema`);
      }
      for (const name of declared.body) {
        if (!required.has(name)) problems.push(`${tool.name}: body field "${name}" is required by ${tool.rest.method} ${tool.rest.route} but not in the schema`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('has no tool whose route refuses every API key (MCP only authenticates with API keys)', () => {
    const sources = routeSources();
    const never: string[] = [];
    // Only tools served through their REST route: host tools (server_command) run their own way and only map the route.
    for (const tool of allDeclaredTools()) {
      if (!tool.rest) continue;
      const src = methodSource(sources.get(tool.rest.route) ?? '', tool.rest.method);
      if (/requireUserSession\(|requireUserLevel\(/.test(src)) never.push(`${tool.name}: ${tool.rest.method} ${tool.rest.route}`);
    }
    expect(never, 'These tools can never work for an API key: allow-list the route as "never for API keys" instead').toEqual([]);
  });

  it('lets Full access API keys use the admin routes, but never the API key and access-decision routes', () => {
    const sources = routeSources();
    for (const route of ['users', 'permission-groups', 'cluster/config', 'db/export', 'servers/[serverId]/bosun', 'system/update']) {
      expect(sources.get(route), route).toMatch(/requireUserOrFullKey\(/);
    }
    for (const route of ['api-keys', 'api-keys/[keyId]', 'api-keys/[keyId]/groups', 'access-requests/[id]/decision']) {
      expect(sources.get(route), route).toMatch(/requireUserSession\(|requireUserLevel\(/);
      expect(sources.get(route), route).not.toMatch(/requireUserOrFullKey\(/);
    }
  });

  it('derives the required arguments from a route source', () => {
    const source = [
      "const type = new URL(request.url).searchParams.get('type')?.trim();",
      "if (!type) return NextResponse.json({ error: { message: 'type is required' } }, { status: 400 });",
      'const { name, admin_password } = await request.json();',
      "if (!name || !admin_password) return NextResponse.json({ error: { message: 'name required' } }, { status: 400 });",
    ].join('\n');
    expect(routeRequiredArgs(source)).toEqual({ query: ['type'], body: ['name', 'admin_password'] });
  });

  it('states the permission that adding and provisioning a server needs', () => {
    const tools = allDeclaredTools();
    for (const name of ['server_provision', 'server_provision_keys', 'server_create']) {
      const tool = tools.find(t => t.name === name)!;
      expect(tool.description, name).toContain('Provision and add servers');
      expect(tool.description, name).toContain('Full access has it by default');
    }
  });

  it('requires the type of widget_instances_list and points server_provision at server_create', () => {
    const tools = allDeclaredTools();
    expect(tools.find(t => t.name === 'widget_instances_list')!.inputSchema.required).toContain('type');
    expect(tools.find(t => t.name === 'server_provision')!.description).toContain('server_create');
  });

  it('offers server_provision a plaintext or a secret-handle administrator password, but not both', () => {
    const provision = allDeclaredTools().find(t => t.name === 'server_provision')!;
    expect(provision.inputSchema.required).toEqual(['name', 'hostname', 'admin_username', 'confirm']);
    expect(provision.inputSchema.required).not.toContain('admin_password');
    expect(JSON.stringify(provision.inputSchema.properties)).toContain('admin_password_secret');
    expect(provision.inputSchema.oneOf).toEqual([{ required: ['admin_password'] }, { required: ['admin_password_secret'] }]);
  });

  it('never offers an access token to an MCP tool', () => {
    // A repository token is write-only and only a signed-in user may set it (a PATCH route allow-listed as
    // "never for API keys"). No tool schema may accept a token under any spelling.
    for (const name of ['widget_repositories_list', 'widget_repository_create', 'widget_repositories_import', 'widget_repository_delete']) {
      const tool = allDeclaredTools().find(t => t.name === name)!;
      expect(tool, name).toBeTruthy();
      expect(JSON.stringify(tool.inputSchema).toLowerCase(), name).not.toContain('token');
    }
    const create = allDeclaredTools().find(t => t.name === 'widget_repository_create')!;
    expect(create.description).toContain('private repository');
    expect(create.description).not.toMatch(/public GitHub repository/);
  });

  it('declares the package-secret tool without ever returning a value', () => {
    const secret = allDeclaredTools().find(t => t.name === 'widget_package_secret_set');
    expect(secret).toBeTruthy();
    expect(secret!.description.toLowerCase()).toContain('never returned');
    expect(JSON.stringify(secret!.inputSchema)).toContain('value');
  });
});
