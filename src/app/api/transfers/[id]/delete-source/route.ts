/**
 * The explicit manual delete for a finished copy or an un-deleted move.
 *
 * Only `verified` is accepted: it removes only files whose three hashes agreed and whose verified copy is still at the
 * destination. The destination is read once as a tree; a file is named only when its kind, size and modified time (or
 * content hash) still match the verified copy, and a truncated or unreadable tree skips what it does not cover.
 * Unverified source items are never deleted, so the old `all` scope is refused. `account: "service"` is the
 * explicit admin retry: it needs the delete permission AND the admin permission on the source server, runs the package's
 * `delete_verified_service` action, and is allowed only with `verified`. Its probe must also prove the widget account
 * can list the source folder before a marker-absent answer is trusted. The automatic move never uses it.
 */
import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { ok, fail, failFrom } from '@/lib/api/response';
import { transferStore } from '@/lib/transfer/store';
import { deleteTransferSource, DeleteSourceError } from '@/lib/transfer/runner';
import { FILES_PERMISSIONS } from '@/lib/transfer/files-package';
import { parseDeleteSourceRequest, TransferApiError, type DeleteSourceRequest } from '@/lib/transfer/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { id } = await params;
  let body: unknown;
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  let parsed: DeleteSourceRequest;
  try { parsed = parseDeleteSourceRequest(body); } catch (error) {
    if (error instanceof TransferApiError) return fail(error.message, error.status, error.code);
    throw error;
  }
  try {
    const record = await transferStore.get(id);
    if (!record || (auth.role !== 'admin' && record.ownerUserId !== auth.userId)) {
      return fail('Transfer not found', 404, 'NOT_FOUND');
    }
    if (record.status !== 'done' && record.status !== 'failed' && record.status !== 'cancelled') {
      return fail('The transfer has not finished yet', 409, 'TRANSFER_NOT_FINISHED');
    }
    const denied = await requirePermission(auth, FILES_PERMISSIONS.delete, record.from.serverId);
    if (denied) return denied;
    // The admin retry needs the privileged File Manager grant as well as the ordinary delete permission, on the SOURCE
    // server. The package action is not reachable any other way, so this is the only place that decides it.
    if (parsed.account === 'service') {
      const notAdmin = await requirePermission(auth, FILES_PERMISSIONS.admin, record.from.serverId);
      if (notAdmin) return notAdmin;
    }
    const result = await deleteTransferSource(id, {
      scope: parsed.scope,
      account: parsed.account,
      userId: auth.userId,
      ip: clientIp(request) ?? undefined,
    });
    return ok(result);
  } catch (error) {
    if (error instanceof DeleteSourceError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
