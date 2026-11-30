/** The custom-dashboard order: generated dashboards are ignored, an id that does not exist is still an error. */
import { describe, expect, it } from 'vitest';
import { planDashboardOrder } from './order';

const dashboards = [
  { id: 'home', type: 'home' },
  { id: 'srv-1', type: 'server' },
  { id: 'custom-a', type: 'custom' },
  { id: 'custom-b', type: 'custom' },
];

describe('planDashboardOrder', () => {
  it('orders the custom dashboards', () => {
    expect(planDashboardOrder(['custom-b', 'custom-a'], dashboards)).toEqual({ ok: true, ordered: ['custom-b', 'custom-a'], ignored: [] });
  });

  it('ignores the Home and server dashboards a caller listed', () => {
    expect(planDashboardOrder(['home', 'custom-a', 'srv-1'], dashboards)).toEqual({
      ok: true, ordered: ['custom-a'], ignored: ['home', 'srv-1'],
    });
  });

  it('rejects a list with only generated dashboards, saying why', () => {
    const plan = planDashboardOrder(['home'], dashboards);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toContain('Only custom dashboards can be ordered');
  });

  it('names an id that does not exist', () => {
    const plan = planDashboardOrder(['custom-a', 'nope'], dashboards);
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toBe('Unknown dashboard: nope');
  });
});
