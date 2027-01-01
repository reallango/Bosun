import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { fail, failFrom } from '@/lib/api/response';
import { RuntimeError } from '@/lib/widgets/runtime/execute';
import { widgetTypeApiProblem } from '@/lib/widgets/package-api-level';
import { resolveCamera } from '@/lib/widgets/camera/from-spec';
import { keptPicture, pictureHeaders } from '@/lib/widgets/camera/pictures';

/**
 * One kept picture of a widget camera (level 36):
 * GET /api/servers/:serverId/widget-camera/:widgetType/history/:id
 *
 * The id must be a Bosun-made id (a time and random hex); anything else is a 404 before the file system is touched, so a
 * caller can never ask for another camera's file or walk out of the folder. The permission is checked on every request.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteParams { serverId: string; widgetType: string; id: string }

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
    const picture = keptPicture(resolved.target, p.id);
    if (!picture) return fail('That picture is not kept on this node', 404, 'NOT_FOUND');
    return new NextResponse(new Uint8Array(picture.bytes), {
      status: 200,
      headers: pictureHeaders(picture.type, {
        'X-Bosun-Camera-At': String(picture.at),
        'X-Bosun-Camera-Age': String(Math.max(0, Math.round((Date.now() - picture.at) / 1000))),
      }),
    });
  } catch (error) {
    if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
