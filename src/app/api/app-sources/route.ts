import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { ok, internalError } from '@/lib/api/response';
import { appSourceProviders } from '@/lib/app-sources';

/** The app sources Bosun can browse (Community Apps, ...). Any signed-in user: it is a public catalogue, no secrets. */
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    return ok(appSourceProviders().map(p => ({ id: p.id, label: p.label, description: p.description, placeholder: p.placeholder ?? '', submit: p.submit === true })));
  } catch (error) {
    return internalError(error);
  }
}
