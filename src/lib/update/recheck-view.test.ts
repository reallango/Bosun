import { describe, it, expect } from 'vitest';
import { recheckNodes, recheckSummary, recheckToast, type RecheckStatusView } from './recheck-view';

const missing = (over: Partial<RecheckStatusView['plan'][number]> = {}, nodeOver: Partial<RecheckStatusView['nodes'][number]> = {}): RecheckStatusView => ({
  nodes: [{ id: 'node0', reachable: true, healthy: true, record: { at: 'old' }, ...nodeOver }],
  plan: [{ node: 'node0', server_id: null, container: null, problem: 'node0 has not found which server it runs on.', ...over }],
});

describe('the page after "Check again"', () => {
  it('waits while a node has not written a new record, then reports it as an older build', () => {
    const before = new Map([['node0', 'old']]);
    const nodes = recheckNodes(missing(), ['node0']);
    const waiting = recheckSummary(before, nodes, { timedOut: false });
    expect(waiting).toMatchObject({ phase: 'waiting', unanswered: ['node0'], found: [] });

    const done = recheckSummary(before, nodes, { timedOut: true });
    expect(done.phase).toBe('done');
    expect(recheckToast(done).description).toContain('node0 did not re-check; it may run an older build.');
  });

  it('shows found when the plan now has the server and container', () => {
    const before = new Map([['node0', 'old']]);
    const status = missing({ server_id: 's1', container: 'bosun' }, { record: { at: 'new' } });
    const summary = recheckSummary(before, recheckNodes(status, ['node0']), { timedOut: false });
    expect(summary).toMatchObject({ phase: 'done', found: ['node0'], stillMissing: [], unanswered: [] });
    expect(recheckToast(summary)).toMatchObject({ title: 'Every node found its server', variant: 'success' });
    expect(recheckToast(summary).description).toContain('Found the server for node0.');
  });

  it('says why a node still did not find it, from the plan reason', () => {
    const before = new Map([['node0', 'old']]);
    const status = missing({ problem: 'node0 has not found which server it runs on. It could not ask node1: the SSH account may not use Docker.' }, { record: { at: 'new' } });
    const summary = recheckSummary(before, recheckNodes(status, ['node0']), { timedOut: true });
    expect(summary.stillMissing).toEqual([{ node: 'node0', reason: expect.stringContaining('SSH account may not use Docker') }]);
    const toast = recheckToast(summary);
    expect(toast.variant).toBe('error');
    expect(toast.description).toContain('node0: node0 has not found which server it runs on.');
  });

  it('reports a node that became unreachable instead of claiming it was found', () => {
    const before = new Map([['node0', 'old']]);
    const summary = recheckSummary(before, recheckNodes(missing({}, { reachable: false }), ['node0']), { timedOut: true });
    expect(summary.stillMissing).toEqual([{ node: 'node0', reason: expect.stringContaining('has not found which server') }]);
  });

  it('only follows the nodes the click was meant to help', () => {
    const status: RecheckStatusView = {
      nodes: [
        { id: 'node0', reachable: true, healthy: true, record: { at: 'old' } },
        { id: 'node1', reachable: true, healthy: true, record: { at: 'old' } },
      ],
      plan: [
        { node: 'node0', server_id: null, container: null, problem: 'node0: no host' },
        { node: 'node1', server_id: 's2', container: 'bosun', problem: null },
      ],
    };
    expect(recheckNodes(status, ['node0']).map(n => n.node)).toEqual(['node0']);
  });
});
