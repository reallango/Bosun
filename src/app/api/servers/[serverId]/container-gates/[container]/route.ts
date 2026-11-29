import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { ok, fail, failFrom } from '@/lib/api/response';
import { ContainerGateError, deleteGate, getGate, upsertGate } from '@/lib/reachability/service';

export const dynamic = 'force-dynamic';

/** GET one gate, PUT (create or replace) it, DELETE it. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ serverId: string; container: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, container } = await params;
  try {
    return ok({ gate: await getGate(auth, serverId, container) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof ContainerGateError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ serverId: string; container: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, container } = await params;
  let body: unknown;
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('Invalid JSON body');
  try {
    return ok({ gate: await upsertGate(auth, serverId, container, body, clientIp(request) ?? undefined) }, { status: 200 });
  } catch (error) {
    if (error instanceof ContainerGateError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ serverId: string; container: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, container } = await params;
  try {
    await deleteGate(auth, serverId, container, clientIp(request) ?? undefined);
    return ok({ deleted: true });
  } catch (error) {
    if (error instanceof ContainerGateError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
