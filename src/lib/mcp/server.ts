/** The MCP protocol wiring: a low-level SDK server whose tool list is built per caller. */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { CatalogTool, McpToolCatalog, ToolResult } from './types';
import { errorResult } from './format';
import { errorText } from './errors';

export type ToolHandler = (tool: CatalogTool, args: Record<string, unknown>) => Promise<ToolResult>;

export interface ServerInfo {
  name: string;
  version: string;
}

/** Advertised to every client on initialize: the tool list can change while the connection stays open. */
export function serverCapabilities() {
  return { tools: { listChanged: true } };
}

/**
 * The server behind a standalone GET stream. It serves no requests (POSTs use their own stateless server), only the
 * `notifications/tools/list_changed` this node pushes, so it needs no catalog and no caller permissions.
 */
export function createMcpStreamServer(info: ServerInfo): Server {
  return new Server(info, { capabilities: serverCapabilities() });
}

export function createMcpServer(catalog: McpToolCatalog, call: ToolHandler, info: ServerInfo): Server {
  const server = new Server(info, { capabilities: serverCapabilities() });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: catalog.tools.map(t => ({
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      description: t.description,
      inputSchema: t.inputSchema,
      ...(t.annotations ? { annotations: t.annotations } : {}),
      ...(t._meta ? { _meta: t._meta } : {}),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name, arguments: args } = request.params;
    const tool = catalog.byName.get(name);
    if (!tool) return errorResult(`Unknown tool: ${name}`) as CallToolResult;
    try {
      return await call(tool, (args ?? {}) as Record<string, unknown>) as CallToolResult;
    } catch (error) {
      return errorResult(errorText(error)) as CallToolResult;
    }
  });

  return server;
}
