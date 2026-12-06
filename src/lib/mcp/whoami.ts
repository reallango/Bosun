/**
 * The structured part of access_whoami. The full GET /api/access view lists every permission once per server with its
 * description and the whole text of the last 20 requests, which came to about 77,000 characters for a key with many grants.
 * An agent only needs: who it is, what it holds (grouped, not repeated per permission), which permission ids exist
 * (to ask for one), its servers, and what is pending. The full view stays on the REST endpoint.
 */
import type { accessView } from '@/lib/access/view';

type View = Awaited<ReturnType<typeof accessView>>;

const SHORT = 160;
const short = (s: unknown) => { const t = String(s ?? ''); return t.length <= SHORT ? t : `${t.slice(0, SHORT)}…`; };

export function compactAccessView(view: View) {
  const everywhere: string[] = [];
  const limited: Record<string, string[]> = {};
  for (const [id, where] of Object.entries(view.held as Record<string, unknown>)) {
    if (where === '*') everywhere.push(id); else limited[id] = Array.isArray(where) ? (where as string[]) : [];
  }
  return {
    principal: view.principal,
    held_on_every_server: everywhere.sort(),
    held_on_some_servers: limited,
    limited_grants: view.limited_grants,
    // Just enough to name a permission in access_request; labels and risk help choose, the long descriptions do not.
    catalog: view.catalog.map(d => ({ id: d.id, label: d.label, risk: d.risk, held: d.held, ...(d.can_limit_to_stack_or_container ? { resource_limit: true } : {}) })),
    servers: view.servers,
    requests: view.requests.slice(0, 10).map(r => ({
      id: r.id, kind: r.kind, status: r.status, permission: r.permission, server_name: r.server_name, summary: short(r.summary), created_at: r.created_at,
    })),
    more: 'access_requests_list pages through every request; GET /api/access has the full view with permission descriptions.',
  };
}
