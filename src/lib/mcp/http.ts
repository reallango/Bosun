/** Streamable HTTP transport for /api/mcp, stateless: each request authenticates and gets a fresh transport. */
import { NextRequest, NextResponse } from 'next/server';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { requestOrigin } from './info';
import { addCatalogStream, STREAM_KEEP_ALIVE_MS } from './list-changed';
import { bosunServerInfo, createBosunMcpServer } from './runtime';
import { createMcpStreamServer } from './server';

/** MCP messages are small; tool arguments (a compose file, a settings blob) are the largest part. */
export const MAX_MCP_BODY_BYTES = 1_048_576;

export function wantsMcpStream(request: NextRequest): boolean {
  const accept = request.headers.get('accept') || '';
  return accept.includes('text/event-stream')
    || request.headers.has('mcp-session-id')
    || request.headers.has('mcp-protocol-version')
    || request.headers.has('last-event-id');
}

function jsonRpcError(status: number, message: string, code?: string, headers?: Record<string, string>): NextResponse {
  return NextResponse.json(
    { jsonrpc: '2.0', id: null, error: { code: -32000, message, ...(code ? { data: { code } } : {}) } },
    { status, headers: { 'Cache-Control': 'no-store', ...headers } },
  );
}

async function authFailure(response: NextResponse): Promise<NextResponse> {
  let body: { error?: { message?: string; code?: string } } | null = null;
  try { body = await response.json() as { error?: { message?: string; code?: string } }; } catch { /* not JSON */ }
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  // Never advertise an OAuth resource-metadata document: there is none, and a client that follows the pointer ends up
  // probing /.well-known/oauth-protected-resource with no credentials. A plain Bearer challenge is all that is true.
  if (headers.get('www-authenticate')?.includes('resource_metadata')) headers.delete('www-authenticate');
  if (response.status === 401 && !headers.has('www-authenticate')) {
    headers.set('WWW-Authenticate', 'Bearer realm="bosun"');
  }
  return NextResponse.json(
    {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32001,
        message: body?.error?.message ?? 'Not authenticated',
        ...(body?.error?.code ? { data: { code: body.error.code } } : {}),
      },
    },
    { status: response.status, headers },
  );
}

/** Authenticate, then hand the request to a fresh stateless MCP transport. */
export async function handleMcpRequest(request: NextRequest): Promise<Response> {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return authFailure(auth);

  try {
    const transport = new WebStandardStreamableHTTPServerTransport({
      // Stateless: no session id, no server-side session state, a fresh transport per request (the SDK requires it).
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_MCP_BODY_BYTES,
    });
    const server = await createBosunMcpServer(auth, {
      ip: clientIp(request) ?? undefined,
      headers: request.headers,
      origin: requestOrigin(request),
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close().catch(() => undefined);
    }
  } catch (error) {
    // Never log request headers, bodies or tool arguments: they may hold an API key or a secret parameter.
    console.error('MCP request failed:', error instanceof Error ? error.name : 'unknown error');
    return jsonRpcError(500, 'Internal server error', 'INTERNAL_ERROR');
  }
}

/**
 * The standalone GET stream of Streamable HTTP: an authenticated, otherwise idle SSE response on which this node pushes
 * `notifications/tools/list_changed`. No session id is issued or required (see the MCP Streamable HTTP transport: a
 * session is optional, and the TypeScript SDK opens this stream after `notifications/initialized` gets its 202, with or
 * without one). The transport owns the SSE framing and keep-alive; this function owns the principal cap and cleanup.
 */
export async function handleMcpStream(request: NextRequest): Promise<Response> {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return authFailure(auth);

  let server: Server | null = null;
  const registration = addCatalogStream(String(auth.userId), async () => {
    await server?.sendToolListChanged();
  });
  if (!registration.ok) {
    return jsonRpcError(
      429,
      registration.reason === 'principal'
        ? 'Too many open MCP streams for this account: close one before opening another.'
        : 'Too many open MCP streams on this node: try again later.',
      'TOO_MANY_STREAMS',
      { 'Retry-After': '30' },
    );
  }

  try {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      keepAliveMs: STREAM_KEEP_ALIVE_MS,
      maxRequestBodySize: MAX_MCP_BODY_BYTES,
    });
    server = createMcpStreamServer(bosunServerInfo());
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    if (response.status !== 200 || !response.body) {
      registration.release();
      await server.close().catch(() => undefined);
      return response;
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      registration.release();
      void server?.close().catch(() => undefined);
    };
    if (request.signal.aborted) cleanup();
    else request.signal.addEventListener('abort', cleanup);
    return new Response(sseBody(response.body, cleanup), { status: 200, headers: response.headers });
  } catch (error) {
    registration.release();
    await server?.close().catch(() => undefined);
    console.error('MCP stream failed:', error instanceof Error ? error.name : 'unknown error');
    return jsonRpcError(500, 'Internal server error', 'INTERNAL_ERROR');
  }
}

/**
 * Forward the transport's SSE bytes, opening with a comment so the response headers reach the client (and the proxy)
 * at once instead of at the first keep-alive, and release the stream when the client goes away.
 */
function sseBody(source: ReadableStream<Uint8Array>, cleanup: () => void): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const encoder = new TextEncoder();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    cleanup();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(': connected\n\n'));
    },
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          finish();
          try { controller.close(); } catch { /* already cancelled */ }
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        finish();
        try { controller.error(error); } catch { /* already cancelled */ }
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
}
