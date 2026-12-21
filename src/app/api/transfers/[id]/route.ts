/** One transfer: status, short progress and the result record. Only the owner or an admin may read it. */
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { ok, fail, failFrom } from '@/lib/api/response';
import { transferStore, transferView } from '@/lib/transfer/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { id } = await params;
  try {
    const record = await transferStore.get(id);
    if (!record || (auth.role !== 'admin' && record.ownerUserId !== auth.userId)) {
      return fail('Transfer not found', 404, 'NOT_FOUND');
    }
    return ok({ transfer: transferView(record) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failFrom(error);
  }
}
