import { describe, it, expect } from 'vitest';
import { orphanPlan, orphanCandidate } from './orphans.js';

const now = Date.parse('2026-01-02T00:00:00Z');
const row = (over: Record<string, unknown> = {}) => ({
  id: '1'.repeat(32), kind: 'container', name: 'web', owner: 'user:1', status: 'active',
  privileged: 0, risky: 0, first_seen: '2025-12-01T00:00:00Z', ...over,
});

describe('the orphan sweep', () => {
  it('selects only rows with an owner that no longer exists, past the grace period, never privileged or risky', () => {
    const rows = [
      row(),
      row({ id: '2'.repeat(32), owner: 'user:2' }),
      row({ id: '3'.repeat(32), owner: null }),
      row({ id: '4'.repeat(32), privileged: 1 }),
      row({ id: '5'.repeat(32), risky: 1 }),
      row({ id: '6'.repeat(32), first_seen: '2026-01-01T23:00:00Z' }),
    ];
    const plan = orphanPlan(rows, { now, graceHours: 24, exists: (id: string) => id === 'user:2', policy: 'report' });
    expect(plan.report.map(r => r.id)).toEqual(['1'.repeat(32)]);
    expect(plan.remove).toEqual([]);
  });

  it('removes containers first, then networks, then volumes', () => {
    const rows = [
      row({ id: '1'.repeat(32), kind: 'volume', name: 'v' }),
      row({ id: '2'.repeat(32), kind: 'network', name: 'n' }),
      row({ id: '3'.repeat(32), kind: 'container', name: 'c' }),
    ];
    const plan = orphanPlan(rows, { now, graceHours: 1, exists: new Set(), policy: 'remove' });
    expect(plan.remove.map(r => r.kind)).toEqual(['container', 'network', 'volume']);
    expect(plan.report).toEqual([]);
  });

  it('does nothing when the policy is off', () => {
    expect(orphanPlan([row()], { now, exists: new Set(), policy: 'off' })).toEqual({ report: [], remove: [] });
  });

  it('treats an unreadable first_seen as not yet eligible', () => {
    expect(orphanCandidate(row({ first_seen: '' }), now, 1)).toBe(false);
  });
});
