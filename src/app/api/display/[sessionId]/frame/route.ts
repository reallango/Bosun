import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { hasPermission } from '@/lib/permissions/authorize';
import { fail } from '@/lib/api/response';
import { getDisplaySession, sessionEndpoint, sessionUsable, touchDisplaySession } from '@/lib/display/session';
import { getDisplayManager } from '@/lib/display/manager';

/** The snapshot console's current frame, as PNG. The page polls this through Bosun's own origin (no host connection). */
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
  if (session.protocol !== 'snapshot') return fail('This console is not a snapshot display.', 400, 'NOT_SNAPSHOT');
  try {
    const driver = await getDisplayManager().driver({
      principal: String(auth.userId), serverId: session.serverId, vmId: session.vmId, endpoint: sessionEndpoint(session),
    });
    const shot = await driver.screenshot();
    await touchDisplaySession(session.id).catch(() => undefined);
    return new NextResponse(new Uint8Array(shot.png), {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(shot.png.length),
        'Cache-Control': 'no-store, max-age=0',
        'X-Display-Width': String(shot.width),
        'X-Display-Height': String(shot.height),
        'X-Screen-Width': String(shot.screenWidth),
        'X-Screen-Height': String(shot.screenHeight),
      },
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'The screenshot failed.', 502, 'DISPLAY_FAILED');
  }
}
