/** POST -> revoke every outstanding Approve/Deny link (admin only). */
import { NextRequest, NextResponse } from 'next/server';
import { requireUserSession, requireRole } from '@/lib/auth/middleware';
import { logAudit } from '@/lib/audit/logger';
import { ok, failFrom } from '@/lib/api/response';
import { revokeAllPhoneLinks } from '@/lib/notifications/phone-links';

export async function POST(request: NextRequest) {
  const auth = await requireUserSession(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  try {
    const revoked = await revokeAllPhoneLinks();
    await logAudit({ userId: auth.userId, action: 'config.notifications_revoke_links', category: 'config', status: 'success', details: `${revoked} link(s) revoked` });
    return ok({ revoked });
  } catch (error) {
    return failFrom(error);
  }
}
