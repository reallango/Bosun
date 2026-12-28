import { NextRequest, NextResponse } from 'next/server';
import { ok, failFrom } from '@/lib/api/response';
import { listRemotePackagesCached, manifestHashOf } from '@/lib/widgets/package-source';
import { compareVersions } from '@/lib/widgets/package-manifest';
import { isDifferentRepository, listInstalledPackages, sameOrigin } from '@/lib/widgets/package-store';
import { packageSecretStatus } from '@/lib/widgets/package-secrets';
import { reviewPackage } from '@/lib/widgets/runtime/review';
import { requirePackageAdmin, configuredSource } from '@/lib/widgets/package-routes';
import { repositorySource } from '@/lib/widgets/repositories';
import { requiredApiLevel } from '@/lib/widgets/api-level';
import { apiLevelBanner, apiLevelStatus, installedApiStatus } from '@/lib/widgets/api-level-status';

/**
 * Packages offered by the configured repository and branch (its package folder), with whether each is installed,
 * whether a newer version is available, and whether the installed copy came from another repository.
 * `?refresh=1` skips the 5-minute cache.
 */
export async function GET(request: NextRequest) {
  const auth = await requirePackageAdmin(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const { repository, ref } = await configuredSource();
    const listing = await listRemotePackagesCached(
      ref, new URL(request.url).searchParams.get('refresh') === '1', await repositorySource(repository),
    );
    const installedList = await listInstalledPackages();
    const installed = new Map(installedList.map(p => [p.id, p]));
    const level = await apiLevelStatus();
    const remoteApi = listing.packages.map(p => ({
      id: p.id, name: p.manifest.name, version: p.manifest.version, requiresApi: p.requiresApi,
    }));
    const installedApi = installedList.map(p => ({
      id: p.id, name: p.name, version: p.version, requiresApi: requiredApiLevel(p.manifest.requires),
    }));
    const blocked = installedApiStatus(installedApi, remoteApi, level.apiLevel, { minimum: level.clusterMinimum, nodes: level.nodes });
    const banner = apiLevelBanner(remoteApi, installedApi, level.apiLevel);
    // Installing over a package from another source or author deletes the secrets stored for it: say so in the review.
    const clears = new Set<string>();
    for (const p of installedList) {
      const offered = listing.packages.find(x => x.id === p.id);
      if (!offered || sameOrigin(p, { source: 'github', author: offered.manifest.author, sourceRepo: repository.repo })) continue;
      const status = await packageSecretStatus(p.id, p.manifest.secrets.map(s => s.id));
      if (Object.values(status).some(Boolean)) clears.add(p.id);
    }
    const packages = listing.packages.map(p => {
      const have = installed.get(p.id) ?? null;
      return {
        // What the install request must send back, so the package installed is the one reviewed here.
        manifestHash: manifestHashOf(p.manifest), secretsWillBeCleared: clears.has(p.id),
        id: p.id, name: p.manifest.name, version: p.manifest.version, description: p.manifest.description, author: p.manifest.author,
        widgetTypes: p.manifest.widgets.map(w => w.type), permissions: p.manifest.permissions.map(x => x.id),
        installedVersion: have?.version ?? null, upgradable: !!have && compareVersions(p.manifest.version, have.version) > 0,
        installedRepository: have?.sourceRepo ?? null,
        differentRepository: isDifferentRepository(have, repository.repo),
        requiresApi: p.requiresApi,
        installable: p.installable, blockedReason: p.blockedReason,
        review: reviewPackage(p.manifest),
      };
    });
    return ok({
      ref, repository, apiLevel: level.apiLevel,
      clusterMinimum: level.clusterMinimum, laggingNodes: level.lagging, laggingNodeNames: level.lagging.map(n => n.id),
      cluster: { minimum: level.clusterMinimum, lagging: level.lagging },
      banner, installed: blocked, packages, skipped: listing.skipped,
    });
  } catch (error) {
    return failFrom(error);
  }
}
