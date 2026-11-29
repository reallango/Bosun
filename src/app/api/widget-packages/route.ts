import { NextRequest, NextResponse } from 'next/server';
import { ok, failFrom } from '@/lib/api/response';
import { requirePackageAdmin, configuredSource, listAllInstalled } from '@/lib/widgets/package-routes';
import { listRepositories } from '@/lib/widgets/repositories';

/** Installed widget packages (System widgets first), where packages are listed from, and the repository list. Full access. */
export async function GET(request: NextRequest) {
  const auth = await requirePackageAdmin(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const { repository, ref } = await configuredSource();
    return ok({
      installed: await listAllInstalled(),
      source: { repo: repository.repo, ref, refs: [repository.stableRef, repository.devRef], repository },
      repositories: await listRepositories(),
    });
  } catch (error) {
    return failFrom(error);
  }
}
