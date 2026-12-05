import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireRole } from '@/lib/auth/middleware';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { ok, fail, internalError } from '@/lib/api/response';
import {
  PROVISIONING_MODES, getProvisioningMode, setProvisioningMode, type ProvisioningMode,
} from '@/lib/os/provisioning-mode';

/**
 * Read and change how new servers are provisioned: the legacy code (`legacy`, the default) or the steps in the
 * OS package (`package`). Admin-only: this decides what runs as root/administrator on a host.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  try {
    return ok({ mode: await getProvisioningMode(), modes: PROVISIONING_MODES });
  } catch (error) {
    return internalError(error);
  }
}

export async function PUT(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;

  let body: { mode?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail('Invalid JSON body', 400, 'INVALID_BODY');
  }
  if (typeof body.mode !== 'string' || !PROVISIONING_MODES.includes(body.mode as ProvisioningMode)) {
    return fail('mode must be legacy or package', 400, 'INVALID_VALUE');
  }

  try {
    const previous = await getProvisioningMode();
    const mode = body.mode as ProvisioningMode;
    await setProvisioningMode(mode);
    await logAudit({
      userId: auth.userId,
      action: AuditActions.CONFIG_UPDATE,
      status: 'success',
      details: `os.provisioning_mode: ${previous} -> ${mode}`,
    });
    return ok({ mode, modes: PROVISIONING_MODES });
  } catch (error) {
    return internalError(error);
  }
}
