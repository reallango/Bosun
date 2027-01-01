import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { hasPermission, requirePermission } from '@/lib/permissions/authorize';
import { fail, failFrom } from '@/lib/api/response';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { RuntimeError } from '@/lib/widgets/runtime/execute';
import { widgetTypeApiProblem } from '@/lib/widgets/package-api-level';
import { resolveCamera } from '@/lib/widgets/camera/from-spec';
import { cameraLive } from '@/lib/widgets/camera/live-node';
import { LIVE_MAX_CONNECTION_MS } from '@/lib/widgets/camera/live';
import { liveContentType } from '@/lib/widgets/camera/multipart';
import { ViewerSlot } from '@/lib/widgets/camera/viewer-slot';
import type { TokenPayload } from '@/lib/auth/jwt';

/**
 * Live view of a widget camera (level 36): GET /api/servers/:serverId/widget-camera/:widgetType/live?widget_id=
 *
 * `multipart/x-mixed-replace` of the frames the host sends, at most two a second, to a signed-in person who holds the
 * camera's permission on that server. All viewers of one camera on this node share one host process, which stops ten
 * seconds after the last one left. The permission is checked again every minute (a viewer who lost it is dropped), a
 * connection ends after fifteen minutes and the page reconnects by itself while it is visible, and a viewer that cannot
 * keep up simply misses frames. One audit entry per session, never per frame.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteParams { serverId: string; widgetType: string }

const PERMISSION_RECHECK_MS = 60_000;

async function permitted(auth: TokenPayload, permission: string, serverId: string): Promise<boolean> {
  return hasPermission(auth, permission, serverId).catch(() => false);
}

export async function GET(request: NextRequest, props: { params: Promise<RouteParams> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const p = await props.params;
  const started = Date.now();
  try {
    let resolved;
    try {
      resolved = await resolveCamera(p.serverId, p.widgetType, request.nextUrl.searchParams.get('widget_id'));
    } catch (error) {
      if (error instanceof RuntimeError) {
        const newer = await widgetTypeApiProblem(p.widgetType);
        return newer ? fail(newer, 422, 'NEWER_BOSUN_REQUIRED') : fail(error.message, error.status, error.code);
      }
      throw error;
    }
    const permission = resolved.camera.permission;
    const denied = await requirePermission(auth, permission, p.serverId);
    if (denied) return denied;
    const widgetId = resolved.target.instanceId ?? null;

    const slot = new ViewerSlot();
    const handle = cameraLive().watch(resolved.target, slot);
    if (slot.finished) {
      // As many people as one node allows are already watching this camera.
      return fail('Too many people are watching this camera right now; try again in a moment.', 429, 'TOO_MANY_VIEWERS');
    }

    let closed = false;
    let resolveClosed: () => void = () => {};
    const closedNow = new Promise<void>((resolve) => { resolveClosed = resolve; });
    let expiry: ReturnType<typeof setTimeout> | null = null;
    let recheck: ReturnType<typeof setInterval> | null = null;
    const reason = { value: 'closed' };
    const close = () => {
      if (closed) return;
      closed = true;
      if (recheck) clearInterval(recheck);
      if (expiry) clearTimeout(expiry);
      handle.close();
      resolveClosed();
    };
    // A permission that was taken away, or a session that ended, stops the view: checked again every minute.
    recheck = setInterval(() => {
      void permitted(auth, permission, p.serverId).then((ok) => {
        if (ok) return;
        reason.value = 'denied';
        slot.finish('denied');
        close();
      });
    }, PERMISSION_RECHECK_MS);
    recheck.unref?.();
    // The session ends after fifteen minutes whatever happens; the page reconnects on its own while it is visible.
    expiry = setTimeout(() => { reason.value = 'expired'; close(); }, LIVE_MAX_CONNECTION_MS);
    expiry.unref?.();
    request.signal.addEventListener('abort', () => close(), { once: true });

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await slot.take();
        if ('end' in next) {
          try { controller.close(); } catch { /* already closed */ }
          return;
        }
        try { controller.enqueue(new Uint8Array(next.part)); } catch { close(); }
      },
      cancel() { close(); },
    });

    void closedNow.then(() => {
      void logAudit({
        userId: auth.userId, serverId: p.serverId, action: AuditActions.WIDGET_CAMERA,
        status: reason.value === 'denied' ? 'failure' : 'success',
        details: JSON.stringify({ widget: p.widgetType, widget_id: widgetId, mode: 'live', frames: slot.frames, reason: reason.value }).slice(0, 900),
        durationMs: Date.now() - started, ipAddress: clientIp(request) ?? undefined,
      });
    });

    return new NextResponse(body, {
      status: 200,
      headers: {
        'Content-Type': liveContentType(),
        'Cache-Control': 'private, no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
        // The page shows each part from an object URL of its own (`blob:`), so that policy is named here too.
        'Content-Security-Policy': "default-src 'none'; img-src 'self' data: blob:",
        // nginx must hand every frame on as it arrives (see the image's nginx configuration).
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (error) {
    if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
