import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { ok, fail, internalError } from '@/lib/api/response';
import { appSourceProvider, appToFill, fillToSettings } from '@/lib/app-sources';

/**
 * One app, converted for the New container form: `?id=` (ids contain a slash, so it is a query value), `?name=` for the
 * container name, `?unraid=1` when the target host is Unraid, `?include_risky=1` to keep the elevated optional mounts.
 * Returns the neutral record, the `fill` the form takes (same shape as the Docker `convert` dataset), the risks to show
 * before install and the same settings as the text the Docker create action reads.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ source: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const { source } = await params;
    const provider = appSourceProvider(source);
    if (!provider) return fail('App source not found', 404, 'NOT_FOUND');
    const sp = new URL(request.url).searchParams;
    const id = sp.get('id') ?? '';
    if (!id || id.length > 300) return fail('id is required', 400, 'VALIDATION_ERROR');
    const name = sp.get('name') ?? '';
    if (name && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(name)) return fail('name is not a valid container name', 400, 'VALIDATION_ERROR');
    let app;
    try {
      app = await provider.get(id);
    } catch (e) {
      return fail(`The ${provider.label} list is not available right now: ${e instanceof Error ? e.message : 'unknown error'}`, 502, 'SOURCE_UNAVAILABLE');
    }
    if (!app) return fail('App not found in this source', 404, 'NOT_FOUND');
    const result = appToFill(app, { name: name || undefined, hostIsUnraid: sp.get('unraid') === '1', includeRisky: sp.get('include_risky') === '1' });
    return ok({ app, ...result, settings: fillToSettings(result.fill) });
  } catch (error) {
    return internalError(error);
  }
}
