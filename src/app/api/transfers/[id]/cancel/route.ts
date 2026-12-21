/**
 * Stop a running transfer. Cancellation is honoured until the source deletion begins; after that the verified delete
 * finishes, because stopping it would leave the source half deleted.
 */
import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { ok, fail, failFrom } from '@/lib/api/response';
import { ACTIVE_TRANSFER_STATUSES, transferStore } from '@/lib/transfer/store';
import { cancelTransfer } from '@/lib/transfer/runner';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { id } = await params;
  try {
    const record = await transferStore.get(id);
    if (!record || (auth.role !== 'admin' && record.ownerUserId !== auth.userId)) {
      return fail('Transfer not found', 404, 'NOT_FOUND');
    }
    if (!ACTIVE_TRANSFER_STATUSES.includes(record.status)) {
      return fail('The transfer is not running', 409, 'NOT_RUNNING');
    }
    if (record.status === 'deleting') {
      return fail('The source deletion has already started; stopping it would leave the source half deleted', 409, 'TOO_LATE');
    }
    const result = await cancelTransfer(id, { ip: clientIp(request) ?? undefined });
    if (!result.ok) {
      return fail(result.reason === 'too-late' ? 'The source deletion has already started' : 'The transfer is not running', 409, result.reason === 'too-late' ? 'TOO_LATE' : 'NOT_RUNNING');
    }
    return ok({ cancelRequested: true });
  } catch (error) {
    return failFrom(error);
  }
}
