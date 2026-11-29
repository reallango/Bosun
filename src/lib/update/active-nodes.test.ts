import { describe, expect, it } from 'vitest';
import { activeUpdatingNodes, ROLLOUT_PROGRESS_STALE_MS } from './active-nodes';

const now = Date.parse('2026-06-01T12:00:00.000Z');
const at = (msAgo: number) => new Date(now - msAgo).toISOString();

describe('activeUpdatingNodes', () => {
  it('lists only the running and restarting steps of a fresh rollout', () => {
    expect(activeUpdatingNodes({
      status: 'running', started_at: at(60_000), updated_at: at(10_000),
      steps: [{ node: 'n1', status: 'done' }, { node: 'n2', status: 'running' }, { node: 'n3', status: 'restarting' }],
    }, now)).toEqual(['n2', 'n3']);
  });

  it('ignores a finished rollout, and one with no progress for 15 minutes', () => {
    const steps = [{ node: 'n2', status: 'running' }];
    expect(activeUpdatingNodes({ status: 'done', updated_at: at(1_000), steps }, now)).toEqual([]);
    expect(activeUpdatingNodes({ status: 'running', updated_at: at(ROLLOUT_PROGRESS_STALE_MS + 1), steps }, now)).toEqual([]);
    expect(activeUpdatingNodes({ status: 'running', started_at: at(ROLLOUT_PROGRESS_STALE_MS + 1), steps }, now)).toEqual([]);
    expect(activeUpdatingNodes(null, now)).toEqual([]);
  });

  it('uses started_at for records written before updated_at existed', () => {
    expect(activeUpdatingNodes({ status: 'running', started_at: at(60_000), steps: [{ node: 'n1', status: 'running' }] }, now)).toEqual(['n1']);
  });
});
