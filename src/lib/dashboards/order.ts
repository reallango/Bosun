/**
 * The custom-dashboard order. Home and per-server dashboards are generated, not ordered by hand, so an order that
 * mentions them ignores them (a caller can pass every dashboard it lists without having to filter) but still rejects
 * an id that does not exist at all.
 */
export interface DashboardRef {
  id: string;
  type: string;
}

export type DashboardOrder =
  | { ok: true; ordered: string[]; ignored: string[] }
  | { ok: false; error: string };

export function planDashboardOrder(order: string[], dashboards: DashboardRef[]): DashboardOrder {
  const types = new Map(dashboards.map(d => [String(d.id), String(d.type)]));
  const unknown = order.filter(id => !types.has(id));
  if (unknown.length) return { ok: false, error: `Unknown dashboard${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}` };
  const ordered = order.filter(id => types.get(id) === 'custom');
  const ignored = order.filter(id => types.get(id) !== 'custom');
  if (!ordered.length) return { ok: false, error: 'Only custom dashboards can be ordered; the Home and server dashboards have a fixed order.' };
  return { ok: true, ordered, ignored };
}
