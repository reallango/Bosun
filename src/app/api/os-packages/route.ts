import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { internalError } from '@/lib/api/response';
import { loadOsPackages } from '@/lib/os/loader';

/** How many servers use each platform id; a read-only count for the settings table. */
async function serversUsing(): Promise<Record<string, number>> {
  try {
    const r = await rqlite.query('SELECT platform, COUNT(*) AS n FROM servers GROUP BY platform');
    const out: Record<string, number> = {};
    for (const row of rowsToObjects(r)) out[String(row.platform)] = Number(row.n);
    return out;
  } catch {
    return {};
  }
}

/**
 * The effective OS packages, for the platform pickers and the settings screen. Any signed-in user may read the
 * package list: it holds no secrets. `?usage=1` adds the server counts and needs `os_packages.manage`.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const usage = new URL(request.url).searchParams.get('usage') === '1';
    if (usage) {
      const denied = await requirePermission(auth, 'os_packages.manage');
      if (denied) return denied;
    }
    const counts = usage ? await serversUsing() : {};
    const packages = loadOsPackages().map(pkg => ({
      id: pkg.id,
      name: pkg.manifest.name,
      label: pkg.manifest.label,
      icon: pkg.manifest.icon,
      family: pkg.manifest.family,
      version: pkg.manifest.version,
      requiresApi: pkg.manifest.requires?.api ?? 1,
      adminUser: pkg.manifest.adminUser,
      adminHint: pkg.manifest.adminHint,
      adminKeyNote: pkg.manifest.adminKeyNote,
      provisionNote: pkg.manifest.provisionNote,
      transportNote: pkg.manifest.transportNote,
      source: pkg.source,
      protected: pkg.protected,
      installed: pkg.installed,
      fallbackReason: pkg.fallbackReason,
      ...(usage ? { serversUsing: counts[pkg.id] ?? 0 } : {}),
    }));
    return NextResponse.json({ data: packages });
  } catch (error) {
    return internalError(error);
  }
}
