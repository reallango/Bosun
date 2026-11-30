import { describe, expect, it } from 'vitest';
import { bannerNotice, type BannerSummary } from './banner';

const base = (over: Partial<BannerSummary> = {}): BannerSummary => ({
  state: 'reduced', voters: 3, reachable_voters: 2, quorum_size: 2,
  offline: ['n2'], updating: [], ...over,
});

describe('the cluster banner and a rollout', () => {
  it('is neutral while the only unreachable voter is being updated', () => {
    expect(bannerNotice(base({ updating: ['n2'] }))).toEqual({ tone: 'info', down: 0, updating: ['n2'] });
  });

  it('still warns about another voter that is really offline', () => {
    expect(bannerNotice(base({ offline: ['n2', 'n3'], updating: ['n2'] }))).toEqual({ tone: 'warning', down: 1, updating: ['n2'] });
  });

  it('does not hide an offline node behind a stale or finished record', () => {
    expect(bannerNotice(base()).tone).toBe('warning');
    expect(bannerNotice(base({ state: 'ok', offline: [], updating: [] })).tone).toBe('none');
  });

  it('keeps the red no-leader warning', () => {
    expect(bannerNotice(base({ state: 'no_quorum', reachable_voters: 1, updating: ['n2'] })).tone).toBe('danger');
  });
});
