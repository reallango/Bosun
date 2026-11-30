import { NextRequest, NextResponse } from 'next/server';
import { ok, failFrom } from '@/lib/api/response';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { deleteRepository, getRepository } from '@/lib/widgets/repositories';
import { requirePackageAdmin, requestIp } from '@/lib/widgets/package-routes';

/** Remove a repository from the list. Packages already installed from it stay installed. */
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
