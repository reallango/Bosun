import { NextRequest, NextResponse } from 'next/server';
import { ok, failFrom } from '@/lib/api/response';
import { requirePackageAdmin, configuredSource, listAllInstalled } from '@/lib/widgets/package-routes';
import { listRepositories } from '@/lib/widgets/repositories';
import { apiLevelBanner, apiLevelStatus } from '@/lib/widgets/api-level-status';

/** Installed widget packages (System widgets first), where packages are listed from, and the repository list. Full access. */
export async function GET(request: NextRequest) {
  const auth = await requirePackageAdmin(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const { repository, ref } = await configuredSource();
    const installed = await listAllInstalled();
    const level = await apiLevelStatus();
    // Available packages can add newer-version issues; this covers installed packages that already cannot run here.
    const banner = apiLevelBanner([], installed.filter(p => !p.system), level.apiLevel);
    return ok({
      installed,
      source: { repo: repository.repo, ref, refs: [repository.stableRef, repository.devRef], repository },
      repositories: await listRepositories(),
      apiLevel: level.apiLevel,
      clusterMinimum: level.clusterMinimum, laggingNodes: level.lagging, laggingNodeNames: level.lagging.map(n => n.id),
      cluster: { minimum: level.clusterMinimum, lagging: level.lagging },
      banner,
    });
  } catch (error) {
    return failFrom(error);
  }
}
