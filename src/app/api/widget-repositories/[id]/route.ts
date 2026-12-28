import { NextRequest, NextResponse } from 'next/server';
import { ok, fail, failFrom } from '@/lib/api/response';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { deleteRepository, getRepository, setRepositoryToken } from '@/lib/widgets/repositories';
import { requirePackageAdmin, requestIp } from '@/lib/widgets/package-routes';
import { requireUserLevel } from '@/lib/auth/middleware';

/** Remove a repository from the list. Packages already installed from it stay installed. Its token goes with it. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requirePackageAdmin(request);
  if (auth instanceof NextResponse) return auth;
  const { id } = await params;
  try {
    const repo = await getRepository(id);
    await deleteRepository(id);
    await logAudit({
      userId: auth.userId, action: AuditActions.WIDGET_REPOSITORY_DELETE, status: 'success', ipAddress: requestIp(request),
      details: `${repo?.name ?? id}: ${repo?.repo ?? ''}`,
    });
    return ok({ removed: id });
  } catch (error) {
    await logAudit({
      userId: auth.userId, action: AuditActions.WIDGET_REPOSITORY_DELETE, status: 'failure', ipAddress: requestIp(request),
      details: `${id}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
    });
    return failFrom(error);
  }
}

/**
 * Set, replace ({ token: "..." }) or remove ({ token: null }) a repository's access token. The token is write-only:
 * the answer says whether one is stored. A signed-in user with Full access is required; an API key cannot do this.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireUserLevel(request, 'admin');
  if (auth instanceof NextResponse) return auth;
  const { id } = await params;
  let body: { token?: unknown };
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  if (!Object.prototype.hasOwnProperty.call(body, 'token')) return fail('token required (a token string, or null to remove it)');
  const token = body.token;
  if (token !== null && typeof token !== 'string') return fail('token must be a string, or null to remove it');
  const action = token === null ? AuditActions.WIDGET_REPOSITORY_TOKEN_REMOVE : AuditActions.WIDGET_REPOSITORY_TOKEN_SET;
  try {
    const repo = await setRepositoryToken(id, token);
    await logAudit({
      userId: auth.userId, action, status: 'success', ipAddress: requestIp(request),
      details: `${repo.name}: ${repo.repo} (access token ${token === null ? 'removed' : 'set'})`,
    });
    return ok({ repository: repo });
  } catch (error) {
    await logAudit({
      userId: auth.userId, action, status: 'failure', ipAddress: requestIp(request),
      details: `${id}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
    });
    return failFrom(error);
  }
}
