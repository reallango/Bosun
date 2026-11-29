import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { ok, fail, failFrom } from '@/lib/api/response';
import { checkGateNow, ContainerGateError } from '@/lib/reachability/service';

export const dynamic = 'force-dynamic';

/** POST: run the gate's check once (read-only; the stored state does not change). */
export async function POST(request: NextRequest, { params }: { params: Promise<{ serverId: string; container: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, container } = await params;
  try {
    return ok({ result: await checkGateNow(auth, serverId, container) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof ContainerGateError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
