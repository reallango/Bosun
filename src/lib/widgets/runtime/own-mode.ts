/**
 * The one decision the REST action route and the MCP action tool share: a caller that holds the action's permission runs
 * it unchanged; a caller that holds only the action's `own` permission runs it in own mode. Keeping this here stops the
 * two channels from drifting. Schedules, reachability and Portainer call `runWidgetAction` directly and stay on the full
 * permission only.
 */
import type { ActionSpec } from './spec';
import type { ResourceContext } from '@/lib/permissions/evaluate';

export type ActionDenial = unknown | null;
export type ActionPermissionCheck = (permission: string, resource?: ResourceContext) => Promise<ActionDenial>;

export type ActionAccess =
  | { ok: true; ownMode: boolean }
  | { ok: false; denied: ActionDenial; unavailable?: string };

export async function resolveActionAccess(
  action: Pick<ActionSpec, 'permission' | 'own'>,
  check: ActionPermissionCheck,
  resource?: ResourceContext,
): Promise<ActionAccess> {
  const denied = await check(action.permission, resource);
  if (!denied) return { ok: true, ownMode: false };
  if (action.own) {
    const ownDenied = await check(action.own.permission, resource);
    if (!ownDenied) {
      if (action.own.unavailable) return { ok: false, denied, unavailable: action.own.unavailable };
      return { ok: true, ownMode: true };
    }
  }
  return { ok: false, denied };
}
