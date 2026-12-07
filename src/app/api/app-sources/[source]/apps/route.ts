import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { ok, fail, internalError } from '@/lib/api/response';
import { appSourceProvider } from '@/lib/app-sources';

/** Search one source: `?q=`, `?category=`, `?limit=` (at most 100), `?offset=`. The source's list is fetched and cached on this node. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ source: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const { source } = await params;
    const provider = appSourceProvider(source);
    if (!provider) return fail('App source not found', 404, 'NOT_FOUND');
    const sp = new URL(request.url).searchParams;
    const num = (k: string): number | undefined => { const v = sp.get(k); return v !== null && /^\d{1,6}$/.test(v) ? Number(v) : undefined; };
    const q = (sp.get('q') ?? '').slice(0, 200);
    const category = (sp.get('category') ?? '').slice(0, 80);
    try {
      return ok(await provider.search({ query: q, category, limit: num('limit'), offset: num('offset') }));
    } catch (e) {
      return fail(`The ${provider.label} list is not available right now: ${e instanceof Error ? e.message : 'unknown error'}`, 502, 'SOURCE_UNAVAILABLE');
    }
  } catch (error) {
    return internalError(error);
  }
}
