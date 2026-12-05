import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { listAdapters } from '@/lib/os/registry';
import { internalError } from '@/lib/api/response';

/**
 * The installed OS packages, for the platform pickers. Any signed-in user may read this: it holds no secrets.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const packages = listAdapters().map(adapter => ({
      id: adapter.id,
      name: adapter.manifest.name,
      label: adapter.manifest.label,
      icon: adapter.manifest.icon,
      family: adapter.family,
      version: adapter.manifest.version,
      adminUser: adapter.manifest.adminUser,
      adminHint: adapter.manifest.adminHint,
      adminKeyNote: adapter.manifest.adminKeyNote,
      provisionNote: adapter.manifest.provisionNote,
      transportNote: adapter.manifest.transportNote,
    }));
    return NextResponse.json({ data: packages });
  } catch (error) {
    return internalError(error);
  }
}
