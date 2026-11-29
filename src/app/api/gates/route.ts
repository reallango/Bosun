import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { ok, failFrom } from '@/lib/api/response';
import { listGates } from '@/lib/reachability/service';

export const dynamic = 'force-dynamic';

/** GET: every reachability gate on every server the caller may see. */
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    return ok({ gates: await listGates(auth) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failFrom(error);
  }
}
