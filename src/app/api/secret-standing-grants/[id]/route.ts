import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireRole, requireUserSession } from '@/lib/auth/middleware';
import { failFrom, ok } from '@/lib/api/response';
import { deleteStandingGrant } from '@/lib/secrets/standing';

/**
 * Delete a standing grant; it stops allowing a use at once. Full access, signed-in people only; an API key can never.
 * Audited as `secret.standing_grant_delete`.
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireUserSession(request);
  if (auth instanceof NextResponse) return auth;
  const denied = requireRole(auth, 'admin');
  if (denied) return denied;
  try {
    return ok(await deleteStandingGrant((await params).id, auth, clientIp(request) ?? undefined));
  } catch (error) {
    return failFrom(error);
  }
}
