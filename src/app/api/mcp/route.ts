import { NextRequest, NextResponse } from 'next/server';
import { handleMcpRequest, handleMcpStream, wantsMcpStream } from '@/lib/mcp/http';
import { mcpInfo, requestOrigin } from '@/lib/mcp/info';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * MCP (Streamable HTTP). POST JSON-RPC messages here; GET without MCP headers describes the endpoint for humans. A GET
 * that accepts text/event-stream is the standalone SSE stream: the server pushes `notifications/tools/list_changed`
 * on it when the tool catalog changes. Other MCP GET requests answer 405, because messages still go by POST.
 */
export async function GET(request: NextRequest) {
  const accept = request.headers.get('accept') || '';
  if (accept.includes('text/event-stream')) {
    return handleMcpStream(request);
  }
  if (wantsMcpStream(request)) {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'POST JSON-RPC messages to /api/mcp, or GET with Accept: text/event-stream to receive tool list change notifications.' } },
      { status: 405, headers: { Allow: 'GET, POST', 'Cache-Control': 'no-store' } },
    );
  }
  return NextResponse.json(mcpInfo(requestOrigin(request)), { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  return handleMcpRequest(request);
}

export async function DELETE() {
  return NextResponse.json(
    { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed: this MCP endpoint is stateless; close the event stream to stop notifications.' } },
    { status: 405, headers: { Allow: 'GET, POST', 'Cache-Control': 'no-store' } },
  );
}
