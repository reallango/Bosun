import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { hasPermission } from '@/lib/permissions/authorize';
import { fail, ok } from '@/lib/api/response';
import { logAudit } from '@/lib/audit/logger';
import { closeDisplaySession, getDisplaySession, idleTimeoutMs, sessionUsable } from '@/lib/display/session';

/**
 * The console page's own view of its display session: the name, protocol, warning and (for the owner only) the VNC
 * password. The session was created by the package's display action, which already checked its permission; that
 * permission is checked again here so a revoked grant closes the page on its next load.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { sessionId } = await params;
  const session = await getDisplaySession(sessionId);
  if (!session || !sessionUsable(session, String(auth.userId))) {
    return fail('This console session has expired or belongs to someone else. Open the console again.', 404, 'DISPLAY_SESSION_NOT_FOUND');
  }
  if (!(await hasPermission(auth, session.permission, session.serverId))) {
    return fail('Not permitted: the console permission for this server is no longer held.', 403, 'FORBIDDEN');
  }
  return ok({
    session: {
      id: session.id,
      server_id: session.serverId,
      vm_id: session.vmId,
      vm_name: session.vmName,
      protocol: session.protocol,
      warning: session.warning,
      ...(session.password ? { password: session.password } : {}),
      idle_timeout_sec: Math.round(idleTimeoutMs() / 1000),
      expires_at: new Date(session.expiresAt).toISOString(),
    },
  });
}

/** Close a session from the page (the tab is closing or the person pressed Close). */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { sessionId } = await params;
  const session = await getDisplaySession(sessionId);
  if (!session || !sessionUsable(session, String(auth.userId))) {
    return fail('This console session has expired or belongs to someone else.', 404, 'DISPLAY_SESSION_NOT_FOUND');
  }
  await closeDisplaySession(session.id);
  await logAudit({
    userId: auth.userId, serverId: session.serverId, action: 'display.close', status: 'success',
    details: `session ${session.id} closed from the console page`, ipAddress: clientIp(request) ?? undefined,
  });
  return ok({ closed: true });
}
