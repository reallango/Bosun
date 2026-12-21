/**
 * Cross-server transfers: POST starts a background job and answers with its id; GET lists recent jobs for the caller.
 * Only a small JSON command crosses the network. File bytes travel host A -> SSH -> Bosun -> SSH -> host B, never
 * through the browser, so a Cloudflare tunnel's request-body limit is irrelevant.
 */
import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { consumeActionRateLimit } from '@/lib/utils/rate-limiter';
import { ok, fail, failFrom } from '@/lib/api/response';
import { loadServer, loadWidgetSpec, RuntimeError } from '@/lib/widgets/runtime/execute';
import { parseTransferRequest, TransferApiError } from '@/lib/transfer/api';
import { loadTransferLimits } from '@/lib/transfer/limits';
import { startTransfer } from '@/lib/transfer/runner';
import { transferStore, transferView } from '@/lib/transfer/store';
import { FILES_PACKAGE_ID, FILES_PERMISSIONS } from '@/lib/transfer/files-package';
import type { TransferRequest, TransferStatus } from '@/lib/transfer/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const STATUSES: TransferStatus[] = ['queued', 'running', 'verifying', 'deleting', 'done', 'failed', 'cancelled'];

/** The newest transfers. A non-admin sees only their own; an admin may pass ?userId=<id> or ?userId=all. */
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const params = request.nextUrl.searchParams;
    const rawLimit = params.get('limit');
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    if (!Number.isFinite(limit) || limit < 1) return fail('limit must be a positive number');
    const rawStatus = params.get('status');
    if (rawStatus !== null && !STATUSES.includes(rawStatus as TransferStatus)) {
      return fail(`status must be one of ${STATUSES.join(', ')}`);
    }
    const requestedUser = params.get('userId');
    let ownerUserId: string | null;
    if (auth.role === 'admin') ownerUserId = requestedUser === null || requestedUser === 'all' ? null : requestedUser;
    else {
      if (requestedUser !== null && requestedUser !== auth.userId && requestedUser !== 'all') {
        return fail('Not permitted: you can only list your own transfers', 403, 'FORBIDDEN');
      }
      ownerUserId = auth.userId;
    }
    const records = await transferStore.list({
      ownerUserId,
      limit: Math.min(200, Math.floor(limit)),
      status: (rawStatus as TransferStatus | null) ?? null,
    });
    return ok({ transfers: records.map(transferView) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failFrom(error);
  }
}

/** Start a transfer. Pre-flight permission checks happen here, before any byte moves. */
export async function POST(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const rate = consumeActionRateLimit(auth.userId);
  if (!rate.allowed) return fail('Too many actions, slow down', 429, 'RATE_LIMITED');

  let body: unknown;
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  let input: TransferRequest;
  try { input = parseTransferRequest(body); } catch (error) {
    if (error instanceof TransferApiError) return fail(error.message, error.status, error.code);
    throw error;
  }
  if (input.from.serverId === input.to.serverId) {
    return fail('Source and destination are the same server; use the File Manager copy or move action instead', 400, 'SAME_SERVER');
  }

  try {
    await Promise.all([loadServer(input.from.serverId), loadServer(input.to.serverId)]);
  } catch (error) {
    if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
  if (!(await loadWidgetSpec(FILES_PACKAGE_ID))) {
    return fail('The File Manager widget package is not installed, so cross-server transfers are not available', 409, 'FILES_PACKAGE_MISSING');
  }

  const sourceRead = await requirePermission(auth, FILES_PERMISSIONS.read, input.from.serverId);
  if (sourceRead) return sourceRead;
  const destinationWrite = await requirePermission(auth, FILES_PERMISSIONS.write, input.to.serverId);
  if (destinationWrite) return destinationWrite;
  if (input.mode === 'move') {
    const sourceDelete = await requirePermission(auth, FILES_PERMISSIONS.delete, input.from.serverId);
    if (sourceDelete) return sourceDelete;
  }

  try {
    const limits = await loadTransferLimits();
    const [sourceActive, destinationActive] = await Promise.all([
      transferStore.activeCount(input.from.serverId),
      transferStore.activeCount(input.to.serverId),
    ]);
    if (sourceActive >= limits.maxConcurrent || destinationActive >= limits.maxConcurrent) {
      return fail(`Too many transfers are already running for one of these servers (limit ${limits.maxConcurrent})`, 429, 'TRANSFER_LIMIT');
    }
    const record = await transferStore.create({
      ownerUserId: auth.userId,
      from: input.from,
      to: input.to,
      mode: input.mode,
      conflict: input.conflict,
      preserveMtime: input.preserveMtime !== false,
    });
    startTransfer(record.id, { ip: clientIp(request) ?? undefined });
    return NextResponse.json({ data: { id: record.id } }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failFrom(error);
  }
}
