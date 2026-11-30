/**
 * What the Widgets settings page says about widget API levels: which packages need a newer Bosun, why an update is
 * blocked, and the cluster's lowest level. Pure helpers are used by the routes and unit-tested; `apiLevelStatus`
 * reads the live cluster once per request.
 */
import { WIDGET_API_LEVEL } from '@/lib/widgets/api-level';
import { clusterApiState, clusterCanRun, nodesBehind, type NodeApiLevel } from '@/lib/widgets/cluster-level';
import { compareVersions } from '@/lib/widgets/package-manifest';

export interface ApiPackage {
  id: string;
  name: string;
  version: string;
  requiresApi: number;
}

export type ApiLevelIssueKind = 'available' | 'update' | 'installed';

export interface ApiLevelIssue extends ApiPackage {
  kind: ApiLevelIssueKind;
}

export interface ApiLevelBanner {
  count: number;
  issues: ApiLevelIssue[];
  more: number;
  message: string;
}

export interface ClusterLevels {
  minimum: number | null;
  nodes: readonly NodeApiLevel[];
}

export type BlockedUpdateReason = 'node' | 'cluster';

export interface BlockedUpdate {
  version: string;
  requiresApi: number;
  reason: BlockedUpdateReason;
  /** The first node behind it, for the cluster case. */
  node: { id: string; level: number | null } | null;
  message: string;
}

export interface InstalledApiStatus {
  id: string;
  name: string;
  version: string;
  requiresApi: number;
  blockedUpdate: BlockedUpdate | null;
}

export interface ApiLevelStatus {
  apiLevel: number;
  clusterMinimum: number | null;
  nodes: NodeApiLevel[];
  lagging: NodeApiLevel[];
}

/** The live cluster state the page needs. Falls back to this node alone, like `clusterApiState`. */
export async function apiLevelStatus(): Promise<ApiLevelStatus> {
  const { minimum, nodes } = await clusterApiState();
  return { apiLevel: WIDGET_API_LEVEL, clusterMinimum: minimum, nodes, lagging: nodesBehind(nodes, WIDGET_API_LEVEL) };
}

/**
 * Packages that need a higher level than this node has: available ones, newer versions of installed ones, and
 * installed packages that cannot run here at all. One issue per package id. Pure.
 */
export function apiLevelIssues(
  remote: readonly ApiPackage[], installed: readonly ApiPackage[], nodeLevel: number,
): ApiLevelIssue[] {
  const installedById = new Map(installed.map(p => [p.id, p]));
  const seen = new Set<string>();
  const issues: ApiLevelIssue[] = [];
  for (const p of installed) {
    if (p.requiresApi <= nodeLevel) continue;
    issues.push({ ...p, kind: 'installed' });
    seen.add(p.id);
  }
  for (const p of remote) {
    if (p.requiresApi <= nodeLevel || seen.has(p.id)) continue;
    const have = installedById.get(p.id);
    if (have) {
      if (compareVersions(p.version, have.version) <= 0) continue;
      issues.push({ ...p, kind: 'update' });
    } else {
      issues.push({ ...p, kind: 'available' });
    }
    seen.add(p.id);
  }
  return issues.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** The page banner, or null when every listed and installed package can run here. Pure. */
export function apiLevelBanner(
  remote: readonly ApiPackage[], installed: readonly ApiPackage[], nodeLevel: number,
): ApiLevelBanner | null {
  const issues = apiLevelIssues(remote, installed, nodeLevel);
  if (!issues.length) return null;
  const shown = issues.slice(0, 5);
  const more = issues.length - shown.length;
  const names = shown.map(i => {
    const suffix = i.kind === 'installed' ? ' (installed but cannot run on this node)' : '';
    return `${i.name} ${i.version} needs ${i.requiresApi}${suffix}`;
  }).join(', ');
  const count = issues.length;
  const message = `${count} widget${count === 1 ? '' : 's'} ${count === 1 ? 'needs' : 'need'} a newer Bosun. ` +
    `This Bosun supports widget API ${nodeLevel}; ${names}${more > 0 ? `, and ${more} more` : ''}. Update Bosun to use them.`;
  return { count, issues, more, message };
}

/** Why a newer listed version cannot be offered to this cluster, or null when it can. Pure. */
export function blockedUpdateFor(
  installed: ApiPackage, remote: ApiPackage, nodeLevel: number, cluster: ClusterLevels,
): BlockedUpdate | null {
  if (compareVersions(remote.version, installed.version) <= 0) return null;
  if (remote.requiresApi <= nodeLevel && clusterCanRun(remote.requiresApi, cluster.minimum)) return null;
  if (remote.requiresApi > nodeLevel) {
    return {
      version: remote.version,
      requiresApi: remote.requiresApi,
      reason: 'node',
      node: null,
      message: `Update to ${remote.version} needs widget API ${remote.requiresApi} (this Bosun: ${nodeLevel}). Update Bosun.`,
    };
  }
  const behind = nodesBehind([...cluster.nodes], remote.requiresApi)[0] ?? null;
  const where = behind
    ? `node ${behind.id} is on API ${behind.level ?? 'unknown'}`
    : 'a cluster node is still behind';
  return {
    version: remote.version,
    requiresApi: remote.requiresApi,
    reason: 'cluster',
    node: behind,
    message: `Update to ${remote.version} needs widget API ${remote.requiresApi}. Finish updating the cluster (${where}).`,
  };
}

/** One blocked-update entry per installed package, for the Installed list. Pure. */
export function installedApiStatus(
  installed: readonly ApiPackage[], remote: readonly ApiPackage[], nodeLevel: number, cluster: ClusterLevels,
): InstalledApiStatus[] {
  const remoteById = new Map(remote.map(p => [p.id, p]));
  return installed.map(p => {
    const next = remoteById.get(p.id);
    return {
      id: p.id, name: p.name, version: p.version, requiresApi: p.requiresApi,
      blockedUpdate: next ? blockedUpdateFor(p, next, nodeLevel, cluster) : null,
    };
  });
}
