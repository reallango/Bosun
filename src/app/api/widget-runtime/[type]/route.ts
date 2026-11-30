import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { ok, fail, failFrom } from '@/lib/api/response';
import { serverTiming } from '@/lib/api/server-timing';
import { loadWidgetSpec } from '@/lib/widgets/runtime/execute';
import { publicSpec } from '@/lib/widgets/runtime/spec';
import { widgetTypeApiProblem } from '@/lib/widgets/package-api-level';

/**
 * How to draw a package widget and which actions it offers, for the browser. The commands that
 * implement the data and the actions, and the account they run as, are never sent.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ type: string }> }) {
  const timing = serverTiming();
  const auth = await requireAuth(request);
  timing.mark('auth');
  if (auth instanceof NextResponse) return timing.apply(auth);
  const { type } = await params;
  try {
    const loaded = await loadWidgetSpec(type);
    timing.mark('db');
    if (!loaded) {
      const newer = await widgetTypeApiProblem(type);
      return timing.apply(newer ? fail(newer, 422, 'NEWER_BOSUN_REQUIRED') : fail('Unknown widget type', 404, 'NOT_FOUND'));
    }
    return timing.apply(ok({ type, packageId: loaded.packageId, spec: publicSpec(loaded.spec) }, { headers: { 'Cache-Control': 'private, max-age=30' } }));
  } catch (error) {
    return timing.apply(failFrom(error));
  }
}
