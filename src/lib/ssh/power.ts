import { getAdapter, NO_SUDO_MARKER } from '@/lib/os/registry';
import type { PlatformId } from '@/lib/os/platforms';

export type PowerAction = 'shutdown' | 'restart';

export function isPowerAction(value: unknown): value is PowerAction {
  return value === 'shutdown' || value === 'restart';
}

/** Marker printed when the SSH user cannot run `sudo` without a password. */
export { NO_SUDO_MARKER };

/**
 * The command that powers a host off or restarts it.
 *
 * The action is scheduled a couple of seconds out and detached, so the SSH
 * command returns normally before the connection drops (otherwise a
 * successful shutdown looks like a failed command). Linux uses non-interactive
 * sudo and fails fast, reporting NO_SUDO_MARKER, when it needs a password.
 * Windows has no sudo: the service account is an administrator.
 */
export function powerCommand(platform: PlatformId, action: PowerAction): string {
  return getAdapter(platform).powerCommand(action);
}
