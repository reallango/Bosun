import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { fail, failFrom } from '@/lib/api/response';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { RuntimeError } from '@/lib/widgets/runtime/execute';
import { widgetTypeApiProblem } from '@/lib/widgets/package-api-level';
import { consumeActionRateLimit } from '@/lib/utils/rate-limiter';
import { resolveCamera } from '@/lib/widgets/camera/from-spec';
import { historyProblem, latestPicture, pictureHeaders, takePicture } from '@/lib/widgets/camera/pictures';
import { isLeader } from '@/lib/cluster/leader';

/**
 * The newest picture of a widget camera (level 36):
 * GET /api/servers/:serverId/widget-camera/:widgetType/latest?widget_id=&fresh=1
 *
 * The permission is checked on every request. `?fresh=1` takes a new picture now (rate limited, one audit entry), which
 * also becomes the newest one. Only the cluster leader keeps pictures: a node that has none takes one itself from the
 * host and says that the kept history is on another node, unless it has a picture to serve.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteParams { serverId: string; widgetType: string }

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
    const denied = await requirePermission(auth, resolved.camera.permission, p.serverId);
    if (denied) return denied;

    const fresh = request.nextUrl.searchParams.get('fresh') === '1';
    const limit = fresh ? consumeActionRateLimit(auth.userId) : { allowed: true };
    if (!limit.allowed) {
      return NextResponse.json({ error: { message: 'Too many pictures at once; wait a moment.', code: 'RATE_LIMITED' } }, { status: 429, headers: { 'Retry-After': '30' } });
    }

    // A node that has no picture of its own takes one from the host (only the leader keeps them; a follower says so).
    const picture = fresh ? null : latestPicture(resolved.target);
    const shown = picture ?? await takePicture(resolved.target);
    const leader = await isLeader();
    void logAudit({
      userId: auth.userId, serverId: p.serverId, action: AuditActions.WIDGET_CAMERA, status: 'success',
      details: JSON.stringify({ widget: p.widgetType, widget_id: resolved.target.instanceId, mode: fresh ? 'fresh' : 'latest', at: shown.at }).slice(0, 900),
      durationMs: Date.now() - started, ipAddress: clientIp(request) ?? undefined,
    });
    const note = historyProblem();
    return new NextResponse(new Uint8Array(shown.bytes), {
      status: 200,
      headers: pictureHeaders(shown.type, {
        'X-Bosun-Camera-At': String(shown.at),
        'X-Bosun-Camera-Age': String(Math.max(0, Math.round((Date.now() - shown.at) / 1000))),
        // Only the leader records: a follower's picture is a fresh one, and the kept history lives on another node.
        'X-Bosun-Camera-History': leader ? 'here' : 'another-node',
        ...(note ? { 'X-Bosun-Camera-History-Problem': note } : {}),
        ...(fresh ? { 'X-Bosun-Camera-Fresh': '1' } : {}),
      }),
    });
  } catch (error) {
    if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
