import { NextRequest, NextResponse } from 'next/server';
import { ok, fail, failFrom } from '@/lib/api/response';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { parseRepositoryFile } from '@/lib/widgets/repository-input';
import { createRepository, listRepositories, RepositoryError } from '@/lib/widgets/repositories';
import { requirePackageAdmin, requestIp } from '@/lib/widgets/package-routes';

/** Add repositories from a text file: one `[name =] owner/name-or-URL [path] [stable] [dev]` per line. */
export async function POST(request: NextRequest) {
  const auth = await requirePackageAdmin(request);
  if (auth instanceof NextResponse) return auth;
  let body: { text?: unknown };
  try { body = await request.json(); } catch { return fail('Invalid JSON body'); }
  if (typeof body.text !== 'string') return fail('text required');
  try {
    const preview = parseRepositoryFile(body.text);
    const existing = new Set((await listRepositories()).map(r => r.repo));
    const created: unknown[] = [];
    const skipped: { repo: string; reason: string }[] = [];
    for (const row of preview.rows) {
      if (existing.has(row.repo)) { skipped.push({ repo: row.repo, reason: 'already in the list' }); continue; }
      try {
        created.push(await createRepository(row, auth.userId));
        existing.add(row.repo);
      } catch (error) {
        skipped.push({ repo: row.repo, reason: error instanceof RepositoryError ? error.message : String(error) });
      }
    }
    await logAudit({
      userId: auth.userId, action: AuditActions.WIDGET_REPOSITORY_IMPORT, status: 'success', ipAddress: requestIp(request),
      details: `added ${created.length}, skipped ${skipped.length}, errors ${preview.errors.length}`,
    });
    return ok({ created, skipped, errors: preview.errors }, { status: created.length ? 201 : 200 });
  } catch (error) {
    return failFrom(error);
  }
}
