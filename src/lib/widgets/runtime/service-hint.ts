/**
 * The one hint shown when a File Manager action is refused for missing rights and the widget runs as the shell
 * account while this user may also run the same action through the admin service account.
 */
export const SERVICE_ACCOUNT_HINT = 'The admin service account may be able to do this.';

// Only a rights refusal earns the hint. Jail, root, link, lock-out, stale-etag and protected-principal refusals are
// policy answers: another account would get the same answer, so they must not suggest one.
const PERMISSION_DENIED = /permission denied|access is denied|access to the path .*? is denied|operation not permitted|does not hold the privilege/i;

export interface ServiceBlockLike { type?: string; elevated?: Record<string, string> }
export interface ServiceActionLike { id: string; permission: string }

/** Does a block in this spec have a service variant this caller may run? */
export function filesServiceAvailable(
  blocks: readonly ServiceBlockLike[] | undefined,
  actions: readonly ServiceActionLike[],
  can: (permission: string, serverId: string) => boolean,
  serverId: string,
): boolean {
  for (const block of blocks ?? []) {
    if (!block.elevated) continue;
    for (const id of Object.values(block.elevated)) {
      const action = actions.find(a => a.id === id);
      if (action && can(action.permission, serverId)) return true;
    }
  }
  return false;
}

/** The hint to show for this message, or null when it is not true advice. */
export function serviceAccountHint(account: unknown, serviceAvailable: boolean, message: string | null | undefined): string | null {
  if (String(account ?? '').trim() === 'service') return null;
  if (!serviceAvailable) return null;
  if (!message || !PERMISSION_DENIED.test(message)) return null;
  return SERVICE_ACCOUNT_HINT;
}

/** The message with the hint appended once, when the hint applies. */
export function withServiceAccountHint(message: string, account: unknown, serviceAvailable: boolean): string {
  const hint = serviceAccountHint(account, serviceAvailable, message);
  return hint && !message.includes(hint) ? `${message} ${hint}` : message;
}
