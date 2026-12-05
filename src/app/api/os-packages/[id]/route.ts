import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { ok, fail, failFrom } from '@/lib/api/response';
import { requireAuth, requireUserOrFullKey, clientIp } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { loadOsPackages, readOsPackageFiles, type ImageOsPackage } from '@/lib/os/loader';
import { removeOsPackage, serversUsingPlatform } from '@/lib/os/package-store';

/** One effective OS package, with its file names/sizes/hashes (never their contents). Any signed-in user. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const { id } = await params;
    const pkg = loadOsPackages().find(p => p.id === id);
    if (!pkg) return fail('OS package not found', 404, 'NOT_FOUND');
    let files = pkg.files ?? {};
    if (!pkg.files && pkg.dir) files = readOsPackageFiles({ id: pkg.id, dir: pkg.dir, manifest: pkg.manifest } as ImageOsPackage);
    const fileList = Object.keys(files).sort().map(name => {
      const text = files[name];
      return { name, size: Buffer.byteLength(text, 'utf8'), sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex') };
    });
    return ok({
      package: {
        id: pkg.id, name: pkg.manifest.name, label: pkg.manifest.label, icon: pkg.manifest.icon,
        family: pkg.manifest.family, version: pkg.manifest.version, requiresApi: pkg.manifest.requires?.api ?? 1,
        source: pkg.source, protected: pkg.protected, installed: pkg.installed, fallbackReason: pkg.fallbackReason,
        manifest: pkg.manifest,
      },
      files: fileList,
      serversUsing: await serversUsingPlatform(pkg.id),
    });
  } catch (error) {
    return failFrom(error);
  }
}

/**
 * Remove an OS package. The bundled Linux and Windows packages are protected (409); a third-party package that
 * servers still use is refused with the list of servers unless `?force=1` (those hosts then show the existing
 * "Unknown platform ... install its OS package" state).
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireUserOrFullKey(request, 'admin');
  if (auth instanceof NextResponse) return auth;
  const denied = await requirePermission(auth, 'os_packages.manage');
  if (denied) return denied;
  try {
    const { id } = await params;
    const force = new URL(request.url).searchParams.get('force') === '1';
    const result = await removeOsPackage(id, { force });
    await logAudit({
      userId: auth.userId, action: AuditActions.OS_PACKAGE_REMOVE, status: 'success', ipAddress: clientIp(request) ?? undefined,
      details: `${id}${force ? ' (forced)' : ''}${result.servers.length ? `; servers: ${result.servers.map(s => s.name).join(', ')}` : ''}`,
    });
    return ok(result);
  } catch (error) {
    return failFrom(error);
  }
}
