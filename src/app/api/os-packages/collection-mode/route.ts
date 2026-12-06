/**
 * Collection cutover flag (`os.collection_mode`). Admin only, like the other system settings.
 *
 *  - legacy:  the built-in collection path (default; nothing changes).
 *  - shadow:  write the legacy result and also run the package path on the same poll, comparing both. This doubles
 *             the SSH commands per poll.
 *  - package: collect through the OS package's probe file and named normalizer.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireRole } from '@/lib/auth/middleware';
import { getConfig, setConfig } from '@/lib/db/migrations';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { ok, fail, failFrom } from '@/lib/api/response';
import {
  COLLECTION_MODE_DESCRIPTION, COLLECTION_MODE_KEY, COLLECTION_MODES, isCollectionMode, parseCollectionMode,
} from '@/lib/os/collection-mode';

async function snapshot() {
  const stored = await getConfig(COLLECTION_MODE_KEY);
  const parsed = parseCollectionMode(stored);
  return {
    mode: parsed.mode,
    stored: parsed.value,
    unknown: parsed.unknown,
    modes: COLLECTION_MODES,
    description: COLLECTION_MODE_DESCRIPTION,
  };
}

export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  try {
    return ok(await snapshot());
  } catch (error) {
    return failFrom(error);
  }
}

export async function PUT(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  try {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return fail('Expected a JSON body', 400, 'INVALID_BODY');
    if (!isCollectionMode(body.mode)) {
      return fail(`mode must be one of ${COLLECTION_MODES.join(', ')}`, 400, 'INVALID_MODE');
    }
    const mode = String(body.mode);
    await setConfig(COLLECTION_MODE_KEY, mode);
    await logAudit({
      userId: auth.userId,
      action: AuditActions.CONFIG_UPDATE,
      status: 'success',
      details: JSON.stringify({ setting: COLLECTION_MODE_KEY, value: mode }),
    });
    return ok(await snapshot());
  } catch (error) {
    return failFrom(error);
  }
}
