/**
 * What Settings → Updates shows after "Check again": which nodes answered (their record changed), which still did not
 * find their server (with the reason), and which did not answer at all (they may run an older build that does not read
 * the request marker).
 */

export interface RecheckNodeView {
  node: string;
  /** The node's recorded `at`, as shown before and after the click. */
  recordAt: string | null;
  reachable: boolean;
  /** The plan found both the node's server and its container. */
  hasHost: boolean;
  /** Why it still cannot update (the plan's problem for this node). */
  problem: string | null;
}

export interface RecheckSummary {
  phase: 'waiting' | 'done';
  found: string[];
  stillMissing: { node: string; reason: string }[];
  /** Nodes that did not record anything new: an older build ignores the marker. */
  unanswered: string[];
}

export interface RecheckStatusView {
  nodes: { id: string; reachable: boolean; healthy: boolean; record: { at?: string } | null }[];
  plan: { node: string; server_id: string | null; container?: string | null; problem?: string | null }[];
}

/** One view per node, or only the `only` nodes (the ones the click was meant to help). */
export function recheckNodes(status: RecheckStatusView, only?: Iterable<string>): RecheckNodeView[] {
  const byNode = new Map(status.plan.map(p => [p.node, p]));
  const byId = new Map(status.nodes.map(n => [n.id, n]));
  const ids = only ? [...new Set(only)] : status.nodes.map(n => n.id);
  return ids.map(id => {
    const n = byId.get(id);
    const p = byNode.get(id);
    if (!n) {
      return {
        node: id, recordAt: null, reachable: false, hasHost: false,
        problem: `${id} is not in the cluster right now.`,
      };
    }
    return {
      node: id,
      recordAt: n.record?.at ?? null,
      reachable: n.reachable && n.healthy,
      hasHost: !!p?.server_id && !!p?.container,
      problem: p?.problem ?? null,
    };
  });
}

/**
 * Compare the nodes' records with the snapshot taken before the click. `timedOut` turns the nodes that never wrote a
 * new record into "did not answer" instead of "waiting".
 */
export function recheckSummary(
  before: ReadonlyMap<string, string | null> | Record<string, string | null>,
  nodes: RecheckNodeView[],
  opts: { timedOut: boolean },
): RecheckSummary {
  const get = (node: string): string | null | undefined =>
    before instanceof Map ? before.get(node) : (before as Record<string, string | null>)[node];
  const found: string[] = [];
  const stillMissing: { node: string; reason: string }[] = [];
  const unanswered: string[] = [];
  for (const n of nodes) {
    if (get(n.node) === undefined) continue;
    if (n.hasHost) { found.push(n.node); continue; }
    if (!n.reachable) { stillMissing.push({ node: n.node, reason: n.problem ?? `${n.node} is not reachable.` }); continue; }
    if (n.recordAt !== get(n.node)) { stillMissing.push({ node: n.node, reason: n.problem ?? 'It did not record why.' }); continue; }
    unanswered.push(n.node);
  }
  return { phase: !opts.timedOut && unanswered.length > 0 ? 'waiting' : 'done', found, stillMissing, unanswered };
}

/** The toast for a finished re-check. */
export function recheckToast(s: RecheckSummary): { title: string; description?: string; variant: 'success' | 'error' | 'default' } {
  const lines: string[] = [];
  if (s.found.length) lines.push(`Found the server for ${s.found.join(', ')}.`);
  for (const m of s.stillMissing) lines.push(`${m.node}: ${m.reason}`);
  for (const node of s.unanswered) lines.push(`${node} did not re-check; it may run an older build.`);
  if (!lines.length) return { title: 'Every node answered', variant: 'success' };
  const failed = s.stillMissing.length > 0 || s.unanswered.length > 0;
  return {
    title: failed ? 'Checked again; some nodes still need help' : 'Every node found its server',
    description: lines.join('\n'),
    variant: failed ? 'error' : 'success',
  };
}
