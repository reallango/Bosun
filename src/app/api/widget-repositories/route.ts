import { NextRequest, NextResponse } from 'next/server';
import { ok, failFrom } from '@/lib/api/response';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { createRepository, listRepositories } from '@/lib/widgets/repositories';
import { requirePackageAdmin, requestIp } from '@/lib/widgets/package-routes';

/** The repositories widget packages can be listed from. Full access, signed-in users only. */
export async function GET(request: NextRequest) {
  const auth = await requirePackageAdmin(request);
  if (auth instanceof NextResponse) return auth;
  try {
    return ok({ repositories: await listRepositories() });
  } catch (error) {
    return failFrom(error);
  }
}

/** Add one repository: { name?, repo, path?, stable_ref?, dev_ref? } (camelCase fields are accepted too). */
export async function POST(request: NextRequest) {
  const auth = await requirePackageAdmin(request);
  if (auth instanceof NextResponse) return auth;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return failFrom(new Error('Invalid JSON body')); }
  try {
    const created = await createRepository({
      name: body.name as string | undefined,
      repo: body.repo as string | undefined,
      path: body.path as string | undefined,
      stableRef: (body.stable_ref ?? body.stableRef) as string | undefined,
      devRef: (body.dev_ref ?? body.devRef) as string | undefined,
    }, auth.userId);
    await logAudit({
      userId: auth.userId, action: AuditActions.WIDGET_REPOSITORY_CREATE, status: 'success', ipAddress: requestIp(request),
      details: `${created.name}: ${created.repo}/${created.path} (Stable ${created.stableRef}, Dev ${created.devRef})`,
    });
    return ok({ repository: created }, { status: 201 });
  } catch (error) {
    await logAudit({
      userId: auth.userId, action: AuditActions.WIDGET_REPOSITORY_CREATE, status: 'failure', ipAddress: requestIp(request),
      details: `${String(body.repo ?? '')}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
    });
    return failFrom(error);
  }
}
