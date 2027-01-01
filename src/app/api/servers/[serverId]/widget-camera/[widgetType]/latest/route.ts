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
 * Without `?fresh=1` this only reads the file Bosun already has: a page that polls it every few seconds must never start
 * a script on the host. When there is none — the camera is not recording, or has not sent a picture yet — it answers 404
 * `NO_PICTURE`, which the page shows as "No picture yet" with a button that asks for one.
 *
 * `?fresh=1` takes a new picture now (rate limited, one audit entry): that is the only case where this route runs
 * anything on the host, and the only case it writes an audit entry for. A picture the browser already has is not sent
 * again: the answer carries an `ETag` of the picture's own time, so `If-None-Match` gets a 304 and the page keeps what it
 * shows instead of downloading the same JPEG every few seconds.
 *
 * The permission is checked on every request. Only the cluster leader keeps pictures: a node that has none takes one
 * itself from the host and says that the kept history is on another node.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteParams { serverId: string; widgetType: string }

/** The picture's identity for a conditional request: its time and its size, both ours. */
function etagOf(at: number, bytes: number): string {
  return `"${Math.floor(at)}-${bytes}"`;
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
    const denied = await requirePermission(auth, resolved.camera.permission, p.serverId);
    if (denied) return denied;

    const fresh = request.nextUrl.searchParams.get('fresh') === '1';
    let picture;
    let fromHost = fresh;
    if (fresh) {
      const limit = consumeActionRateLimit(auth.userId);
      if (!limit.allowed) {
        return NextResponse.json({ error: { message: 'Too many pictures at once; wait a moment.', code: 'RATE_LIMITED' } }, { status: 429, headers: { 'Retry-After': '30' } });
      }
      picture = await takePicture(resolved.target);
    } else {
      // Only what Bosun already has on disk: a poll must cost the host nothing.
      picture = latestPicture(resolved.target);
    }
    const leader = await isLeader();
    if (!picture && !leader) {
      // Only the leader records: a node with no picture takes one from the host itself (once: it is stored here) and
      // says that the kept history is on another node.
      const limit = consumeActionRateLimit(auth.userId);
      if (!limit.allowed) {
        return NextResponse.json({ error: { message: 'The pictures are on another node, which is busy; try again in a moment.', code: 'RATE_LIMITED' } }, { status: 429, headers: { 'Retry-After': '30' } });
      }
      picture = await takePicture(resolved.target);
      fromHost = true;
    }
    if (!picture) {
      return fail('This camera has no picture yet: it is not recording, or it has not sent one.', 404, 'NO_PICTURE');
    }
    const etag = etagOf(picture.at, picture.bytes.length);
    const problem = historyProblem();
    const headers = pictureHeaders(picture.type, {
      ETag: etag,
      'X-Bosun-Camera-At': String(picture.at),
      'X-Bosun-Camera-Age': String(Math.max(0, Math.round((Date.now() - picture.at) / 1000))),
      // Only the leader records: a follower's picture is a fresh one, and the kept history lives on another node.
      'X-Bosun-Camera-History': leader ? 'here' : 'another-node',
      ...(problem ? { 'X-Bosun-Camera-History-Problem': problem } : {}),
      ...(fresh ? { 'X-Bosun-Camera-Fresh': '1' } : {}),
    });

    if (fromHost) {
      // One entry per picture taken, never one per poll: only this case runs a host process.
      void logAudit({
        userId: auth.userId, serverId: p.serverId, action: AuditActions.WIDGET_CAMERA, status: 'success',
        details: JSON.stringify({ widget: p.widgetType, widget_id: resolved.target.instanceId, mode: 'fresh', at: picture.at }).slice(0, 900),
        durationMs: Date.now() - started, ipAddress: clientIp(request) ?? undefined,
      });
    } else if (request.headers.get('if-none-match') === etag) {
      // The page already shows this picture: answer without the bytes.
      return new NextResponse(null, { status: 304, headers });
    }

    return new NextResponse(new Uint8Array(picture.bytes), { status: 200, headers });
  } catch (error) {
    if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
