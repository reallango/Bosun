import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { ok, fail, failFrom } from '@/lib/api/response';
import { GateError, deleteGate, getGate, upsertGate } from '@/lib/reachability/service';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ serverId: string; kind: string; name: string }> };

/** GET one gate, PUT (create or replace) it, DELETE it. */
export async function GET(request: NextRequest, { params }: Params) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, kind, name } = await params;
  try {
    return ok({ gate: await getGate(auth, serverId, kind, name) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof GateError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}

export async function PUT(request: NextRequest, { params }: Params) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, kind, name } = await params;
  let body: unknown;
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('Invalid JSON body');
  try {
    return ok({ gate: await upsertGate(auth, serverId, kind, name, body, clientIp(request) ?? undefined) }, { status: 200 });
  } catch (error) {
    if (error instanceof GateError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, kind, name } = await params;
  try {
    await deleteGate(auth, serverId, kind, name, clientIp(request) ?? undefined);
    return ok({ deleted: true });
  } catch (error) {
    if (error instanceof GateError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
