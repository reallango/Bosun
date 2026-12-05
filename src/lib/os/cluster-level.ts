/**
 * The OS package API level the voting cluster can run.
 *
 * Nodes in a rolling update share one database. Before the bundled seed writes an OS package version that needs a
 * higher OS API level, it compares it with the lowest level among the current voter nodes and defers it when one is
 * behind. A node that reports no level (an older build) counts as level 0 for OS packages. The image copy of a
 * built-in stays in force regardless, so monitoring never goes blank.
 */
import { OS_API_LEVEL } from './api-level';
import { listNodes, configuredWebPort } from '@/lib/update/nodes';
import { nodeName } from '@/lib/network/node-host';

export interface OsNodeLevel {
  id: string;
  /** null when the node did not answer or runs a build without `os_api_level` in /api/health. */
  level: number | null;
}

export interface OsClusterState {
  /** The current voter nodes. */
  nodes: OsNodeLevel[];
  /** The lowest voter level, with an unknown level counted as 0. */
  minimum: number;
}

/** The lowest level among the given (voter) nodes, with an unknown level counted as 0. Pure. */
export function osClusterMinimum(nodes: readonly OsNodeLevel[]): number {
  if (!nodes.length) return 0;
  return nodes.reduce((min, node) => Math.min(min, node.level === null ? 0 : node.level), Number.POSITIVE_INFINITY);
}

/** Whether every node can run a package needing `requiresApi`. Pure. */
export function osClusterCanRun(requiresApi: number, minimum: number): boolean {
  return requiresApi <= minimum;
}

/** Read every voter node's OS API level. Falls back to this node alone when the cluster list fails. */
export async function osClusterState(): Promise<OsClusterState> {
  let nodes: OsNodeLevel[] = [];
  try {
    nodes = (await listNodes(await configuredWebPort())).map(n => ({ id: n.id, level: n.osApiLevel ?? null }));
  } catch {
    nodes = [];
  }
  if (!nodes.length) nodes = [{ id: nodeName(), level: OS_API_LEVEL }];
  return { nodes, minimum: osClusterMinimum(nodes) };
}
