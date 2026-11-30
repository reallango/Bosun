import { NextRequest, NextResponse } from 'next/server';
import { requireUserSession } from '@/lib/auth/middleware';
import { ok, failFrom } from '@/lib/api/response';
import { buildDiagnosticsReport } from '@/lib/diagnostics/report';
import { installConsoleErrorBuffer } from '@/lib/diagnostics/console-buffer';

// The report is live: uptime, cluster health and the error buffer change every time.
export const dynamic = 'force-dynamic';

// This process's console.error lines are the "recent server errors" group; capture them from this point on.
installConsoleErrorBuffer();

/**
 * Sanitized diagnostics for the bug report. Any signed-in user gets the basic set (Bosun + the page's widget
 * versions); Full access also gets cluster, server, widget and server-error groups. API keys are refused: this is a
 * browser report, and the route reads process state rather than acting on the cluster.
 */
export async function GET(request: NextRequest) {
  const auth = await requireUserSession(request);
  if (auth instanceof NextResponse) return auth;
  const types = (request.nextUrl.searchParams.get('types') ?? '').split(',').filter(Boolean);
  try {
    const report = await buildDiagnosticsReport({ full: auth.role === 'admin', widgetTypes: types });
    return ok(report, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failFrom(error);
  }
}
