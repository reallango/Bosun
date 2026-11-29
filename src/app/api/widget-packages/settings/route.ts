import { NextRequest, NextResponse } from 'next/server';
import { ok, fail, failFrom } from '@/lib/api/response';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { setConfig } from '@/lib/db/migrations';
import { isSafeRef } from '@/lib/widgets/package-source';
import { selectedRepository, selectRepository } from '@/lib/widgets/repositories';
import { requirePackageAdmin, configuredRef, requestIp } from '@/lib/widgets/package-routes';

/** Choose the repository and/or branch packages are listed from: { repo_id?, ref? }. */
export async function PUT(request: NextRequest) {
  const auth = await requirePackageAdmin(request);
  if (auth instanceof NextResponse) return auth;
  let body: { repo_id?: unknown; ref?: unknown };
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  if (body.repo_id === undefined && body.ref === undefined) return fail('repo_id or ref required');
  try {
    if (body.repo_id !== undefined) {
      if (typeof body.repo_id !== 'string' || !body.repo_id) return fail('repo_id must be a repository id');
      const repo = await selectRepository(body.repo_id);
      // A new repository starts on its Stable branch; the caller may send a branch in the same request.
      await setConfig('widgets.source_ref', repo.stableRef);
    }
    if (body.ref !== undefined) {
      if (!isSafeRef(body.ref)) return fail('ref must be a safe branch name');
      await setConfig('widgets.source_ref', body.ref);
    }
    const repository = await selectedRepository();
    const ref = await configuredRef();
    await logAudit({
      userId: auth.userId, action: AuditActions.WIDGET_PACKAGE_SETTINGS, status: 'success', ipAddress: requestIp(request),
      details: `repository: ${repository.repo}, branch: ${ref}`,
    });
    return ok({ repository, ref });
  } catch (error) {
    return failFrom(error);
  }
}
