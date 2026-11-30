import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireUserOrFullKey } from '@/lib/auth/middleware';
import { ok, fail, failFrom } from '@/lib/api/response';
import { checkForUpdate, setUpdateConfig, startRollback, startRollout, updateStatus, UpdateError } from '@/lib/update/rollout';
import { parsePackageChoice, type PackageChoice } from '@/lib/widgets/package-rollback';

export const dynamic = 'force-dynamic';

/** Self-update (Settings → Updates). Signed-in Full access only. GET: versions, latest image, plan, problems, current update. */
export async function GET(request: NextRequest) {
  const auth = await requireUserOrFullKey(request, 'admin');
  if (auth instanceof NextResponse) return auth;
  try {
    return ok(await updateStatus(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failFrom(error);
  }
}

/** Settings: { image?, channel?, web_port? }. */
export async function PUT(request: NextRequest) {
  const auth = await requireUserOrFullKey(request, 'admin');
  if (auth instanceof NextResponse) return auth;
  let body: { image?: unknown; channel?: unknown; web_port?: unknown };
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  try {
    return ok({ config: await setUpdateConfig({
      ...(typeof body.image === 'string' ? { image: body.image.trim() } : {}),
      ...(typeof body.channel === 'string' ? { channel: body.channel.trim() } : {}),
      ...(body.web_port !== undefined ? { webPort: Number(body.web_port) } : {}),
    }) });
  } catch (error) {
    if (error instanceof UpdateError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}

/**
 * { action: 'check' } looks for a newer image now; { action: 'start', confirm: true } starts the rolling update;
 * { action: 'rollback', confirm: true, packages } moves every node back to the commit the last finished rollout came
 * from. `packages` chooses the widget package rollback: 'none' (the default), 'all', or a list of package ids.
 */
export async function POST(request: NextRequest) {
  const auth = await requireUserOrFullKey(request, 'admin');
  if (auth instanceof NextResponse) return auth;
  let body: { action?: unknown; confirm?: unknown; packages?: unknown };
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  try {
    if (body.action === 'check') return ok({ latest: await checkForUpdate() });
    if (body.action === 'start' || body.action === 'rollback') {
      if (body.confirm !== true) return fail('Confirmation required', 400, 'CONFIRM_REQUIRED');
      let packages: PackageChoice = 'none';
      if (body.action === 'rollback') {
        const parsed = parsePackageChoice(body.packages);
        if (parsed === null) return fail('packages must be "none", "all" or a list of package ids', 400, 'VALIDATION');
        packages = parsed;
      }
      const rollout = body.action === 'rollback'
        ? await startRollback(auth, clientIp(request) ?? undefined, packages)
        : await startRollout(auth, clientIp(request) ?? undefined);
      return ok({ rollout }, { status: 202 });
    }
    return fail('action must be "check", "start" or "rollback"');
  } catch (error) {
    if (error instanceof UpdateError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
