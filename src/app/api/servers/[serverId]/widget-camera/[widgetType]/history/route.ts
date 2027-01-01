import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { ok, fail, failFrom } from '@/lib/api/response';
import { RuntimeError } from '@/lib/widgets/runtime/execute';
import { widgetTypeApiProblem } from '@/lib/widgets/package-api-level';
import { resolveCamera } from '@/lib/widgets/camera/from-spec';
import { historyOf, historyProblem } from '@/lib/widgets/camera/pictures';
import { isLeader } from '@/lib/cluster/leader';

/**
 * The kept pictures of a widget camera (level 36):
 * GET /api/servers/:serverId/widget-camera/:widgetType/history?widget_id=
 *
 * Times and ids only (the pictures themselves are /history/:id), oldest first. The permission is checked on every
 * request. Only the cluster leader keeps the pictures: a follower answers with what it has (nothing) and says so, so the
 * page can show that the history lives on another node instead of pretending the camera never recorded.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteParams { serverId: string; widgetType: string }

export async function GET(request: NextRequest, props: { params: Promise<RouteParams> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const p = await props.params;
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
    const kept = historyOf(resolved.target);
    const leader = await isLeader();
    return ok({
      pictures: kept.map(k => ({ id: k.id, at: k.at, size: k.size, type: k.type })),
      onThisNode: leader,
      problem: historyProblem(),
      keepEverySec: resolved.target.settings.keepEverySec,
      keepDays: resolved.target.settings.keepDays,
    }, { headers: { 'Cache-Control': 'private, no-store, max-age=0' } });
  } catch (error) {
    if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
