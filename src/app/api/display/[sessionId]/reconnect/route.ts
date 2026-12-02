import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { hasPermission } from '@/lib/permissions/authorize';
import { fail, ok } from '@/lib/api/response';
import { logAudit } from '@/lib/audit/logger';
import { createDisplaySession, displaySessionInfo, getDisplaySession } from '@/lib/display/session';
import { flushDisplayKeyAudit } from '@/lib/display/key-audit';

/**
 * A display session is single-use: the WebSocket bridge claims it, so a second connection for the same id is refused.
 * The console page asks here for a fresh session when its connection drops or the person presses Reconnect. The old
 * session may already be used, closed or past its connect window; ownership and the live permission are checked again.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { sessionId } = await params;
  const old = await getDisplaySession(sessionId);
  if (!old || old.userId !== String(auth.userId)) {
    return fail('This console session has expired or belongs to someone else. Open the console again.', 404, 'DISPLAY_SESSION_NOT_FOUND');
  }
  if (!(await hasPermission(auth, old.permission, old.serverId))) {
    return fail('Not permitted: the console permission for this server is no longer held.', 403, 'FORBIDDEN');
  }
  await flushDisplayKeyAudit(old.id);
  const session = await createDisplaySession({
    userId: old.userId,
    serverId: old.serverId,
    vmId: old.vmId,
    vmName: old.vmName,
    protocol: old.protocol,
    host: old.host,
    port: old.port,
    password: old.password,
    warning: old.warning,
    permission: old.permission,
    config: old.config,
  });
  await logAudit({
    userId: auth.userId, serverId: old.serverId, action: 'display.reconnect', status: 'success',
    details: `session ${old.id} -> ${session.id} for ${old.vmId}`, ipAddress: clientIp(request) ?? undefined,
  });
  return ok({ session: displaySessionInfo(session), url: `/display/${session.id}` });
}
