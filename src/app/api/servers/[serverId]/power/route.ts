import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { performServerPower } from '@/lib/servers/power';
import { ok, fail } from '@/lib/api/response';

/**
 * Shut down or restart a server over SSH. Needs the `power.shutdown` or `power.restart`
 * permission for this server (Read + actions holds both by default). Requires an
 * explicit `confirm: true`, rate limited and audited. See lib/servers/power.ts.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ serverId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId } = await params;

  let body: { action?: unknown; confirm?: unknown };
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  const outcome = await performServerPower(auth, serverId, body.action, body.confirm, clientIp(request) ?? undefined);
  return outcome.ok ? ok({ success: true, action: outcome.action }) : outcome.response;
}
