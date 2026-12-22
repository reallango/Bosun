import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { ok } from '@/lib/api/response';
import { listMyGroupSharing } from '@/lib/secrets/store';

/**
 * The caller's own permission groups and the group-shared secrets it can use through them. Any authenticated
 * principal (signed-in user or API key of any level) may call it; it never returns a value, grant or member list.
 * A database error reads as empty lists.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    return ok(await listMyGroupSharing(auth));
  } catch (error) {
    console.error('Secret groups error:', error);
    return ok({ groups: [], secrets: [] });
  }
}
