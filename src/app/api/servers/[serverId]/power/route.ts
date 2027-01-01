import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { performServerPower } from '@/lib/servers/power';
import { ok, fail } from '@/lib/api/response';

/**
 * Shut down or restart a server over SSH. Needs the `power.shutdown` or `power.restart`
 * permission for this server (Read + actions holds both by default). Requires an
 * explicit `confirm: true`, rate limited and audited. See lib/servers/power.ts.
 *
 * A host that is busy (a package's guard says so) is refused with 409 HOST_BUSY, or 409 HOST_BUSY_UNKNOWN when a guard
 * cannot tell. A signed-in person with Full access may send `override_busy: true` with `override_text` equal to the
 * server's name to skip that one check; an API key gets 403.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ serverId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId } = await params;

  let body: { action?: unknown; confirm?: unknown; override_busy?: unknown; override_text?: unknown };
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  const outcome = await performServerPower(auth, serverId, body.action, body.confirm, clientIp(request) ?? undefined, {
    allowOverride: true, overrideBusy: body.override_busy, overrideText: body.override_text,
  });
  return outcome.ok ? ok({ success: true, action: outcome.action }) : outcome.response;
}
