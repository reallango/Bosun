import { NextRequest, NextResponse } from 'next/server';
import { ok, fail, failFrom } from '@/lib/api/response';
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

/**
 * Add one repository: { name?, repo, path?, stable_ref?, dev_ref?, token? } (camelCase fields are accepted too).
 * A token is for a private repository and is write-only: the response says whether one is stored, never its value.
 * Setting one needs a signed-in user with Full access, so an API key cannot do it.
 */
export async function POST(request: NextRequest) {
  const auth = await requirePackageAdmin(request);
  if (auth instanceof NextResponse) return auth;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  const token = body.token ?? null;
  const apiKey = auth.authType === 'api_key' || auth.userId.startsWith('apikey:');
  if (token !== null && apiKey) {
    return fail('An access token can only be set by a signed-in user with Full access', 403, 'API_KEY_NOT_ALLOWED');
  }
  try {
    const created = await createRepository({
      name: body.name as string | undefined,
      repo: body.repo as string | undefined,
      path: body.path as string | undefined,
      stableRef: (body.stable_ref ?? body.stableRef) as string | undefined,
      devRef: (body.dev_ref ?? body.devRef) as string | undefined,
    }, auth.userId, token);
    await logAudit({
      userId: auth.userId, action: AuditActions.WIDGET_REPOSITORY_CREATE, status: 'success', ipAddress: requestIp(request),
      details: `${created.name}: ${created.repo}/${created.path} (Stable ${created.stableRef}, Dev ${created.devRef})${created.hasToken ? ' (access token set)' : ''}`,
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
