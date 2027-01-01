import { fetchWithAuth } from './fetchWithAuth';
import type { PowerAction } from '@/lib/ssh/power';

export type { PowerAction };

/** An API refusal: the message to show and the machine-readable code (`HOST_BUSY`, `SUDO_REQUIRED`, ...). */
export interface ApiActionError extends Error {
  code?: string;
  status?: number;
}

/** The busy-guard override: only a signed-in person with Full access may send it, with the server's name. */
export interface BusyOverride {
  override_busy: true;
  override_text: string;
}

/**
 * Shut down or restart a server. Throws the API's error message on failure, with `code` set (see ApiActionError).
 * A busy host is refused with `HOST_BUSY` / `HOST_BUSY_UNKNOWN` unless the caller sends an override.
 */
export async function powerServer(serverId: string, action: PowerAction, override?: BusyOverride): Promise<void> {
  const res = await fetchWithAuth(`/api/servers/${serverId}/power`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, confirm: true, ...(override ?? {}) }),
  });
  let json: { error?: { message?: string; code?: string } } = {};
  try { json = await res.json(); } catch { /* empty body */ }
  if (!res.ok || json.error) {
    const error = new Error(json.error?.message || `Request failed (HTTP ${res.status})`) as ApiActionError;
    error.code = json.error?.code;
    error.status = res.status;
    throw error;
  }
}

/** True for the two busy-guard refusals, which the UI answers with the override dialog instead of an error toast. */
export function isBusyRefusal(error: unknown): boolean {
  const code = (error as ApiActionError | null)?.code;
  return code === 'HOST_BUSY' || code === 'HOST_BUSY_UNKNOWN';
}

/**
 * Whether the override is offered to this person at all: Full access, and the permission the action itself needs. The
 * server checks both again, and refuses an override from anyone else.
 */
export function mayOverrideBusy(role: string | null | undefined, holdsPermission: boolean): boolean {
  return role === 'admin' && holdsPermission;
}
