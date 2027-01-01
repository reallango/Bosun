/**
 * The one server power path: shut down or restart a host over SSH, with the permission, explicit
 * confirmation, rate limit, passwordless-sudo check and audit entry that every caller shares.
 * The REST route and the widget `power` action both go through it, so neither is weaker than the other.
 */
import { NextResponse } from 'next/server';
import type { TokenPayload } from '@/lib/auth/jwt';
import { requirePermission } from '@/lib/permissions/authorize';
import { rqlite } from '@/lib/db/rqlite-client';
import { runOnServerId } from '@/lib/ssh/connection-pool';
import { hostExecCommand } from '@/lib/exec/host-command';
import { getAdapter } from '@/lib/os/registry';
import { isPowerAction, powerCommand, NO_SUDO_MARKER, type PowerAction } from '@/lib/ssh/power';
import { consumeActionRateLimit } from '@/lib/utils/rate-limiter';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { fail, failFrom } from '@/lib/api/response';
import { guardHostBusy } from '@/lib/servers/busy-guard';

export const POWER_PERMISSION: Record<PowerAction, string> = {
  shutdown: 'power.shutdown',
  restart: 'power.restart',
};

export type PowerOutcome = { ok: true; action: PowerAction } | { ok: false; response: NextResponse };

/** The busy-guard override a person may send with a power request (see lib/servers/busy-guard.ts). */
export interface PowerOverride {
  /** Set only by the REST power route; any other caller leaves it unset, so none of them can skip the guard. */
  allowOverride?: boolean;
  overrideBusy?: unknown;
  overrideText?: unknown;
}

/** Shut down or restart a server. Returns the success action, or the error response to send back. */
export async function performServerPower(
  auth: TokenPayload, serverId: string, action: unknown, confirm: unknown, ip?: string, override: PowerOverride = {},
): Promise<PowerOutcome> {
  if (!isPowerAction(action)) return { ok: false, response: fail('action must be shutdown or restart') };
  const denied = await requirePermission(auth, POWER_PERMISSION[action], serverId);
  if (denied) return { ok: false, response: denied };
  if (confirm !== true) return { ok: false, response: fail('Confirmation required', 400, 'CONFIRM_REQUIRED') };
  const limit = consumeActionRateLimit(auth.userId);
  if (!limit.allowed) return { ok: false, response: fail('Too many actions, slow down', 429, 'RATE_LIMITED') };

  const started = Date.now();
  const audit = (status: 'success' | 'failure', extra: Record<string, unknown> = {}) => logAudit({
    userId: auth.userId, serverId, action: AuditActions.SERVER_POWER, status,
    details: JSON.stringify({ action, ...extra }), durationMs: Date.now() - started, ipAddress: ip,
  });

  try {
    const srv = await rqlite.query('SELECT platform FROM servers WHERE id = ?', [serverId]);
    if (!srv.values?.length) return { ok: false, response: fail('Server not found', 404, 'NOT_FOUND') };
    // The busy guard is asked last, right before the command runs: a live answer, never a stored one.
    const busy = await guardHostBusy(auth, serverId, {
      action: String(action), auditAction: AuditActions.SERVER_POWER, permission: POWER_PERMISSION[action], ip,
      allowOverride: override.allowOverride === true, overrideBusy: override.overrideBusy, overrideText: override.overrideText,
    });
    if (busy) return { ok: false, response: busy };
    // runOnServerId wraps the command in PowerShell for Windows hosts; the report keeps shutdown.exe's own code.
    const platform = getAdapter(typeof srv.values[0][0] === 'string' ? srv.values[0][0] : null).id;
    const r = await runOnServerId(serverId, hostExecCommand(platform, powerCommand(platform, action)), { timeoutMs: 20_000 });

    if (r.stdout.includes(NO_SUDO_MARKER)) {
      await audit('failure', { error: 'passwordless sudo required' });
      return { ok: false, response: fail('Passwordless sudo is required for the SSH user', 412, 'SUDO_REQUIRED') };
    }
    if (r.exitCode !== 0) {
      const detail = (r.stderr || r.stdout).trim().slice(0, 300);
      await audit('failure', { exitCode: r.exitCode, error: detail });
      return { ok: false, response: fail(detail || `${action} failed (exit ${r.exitCode})`, 502, 'ACTION_FAILED') };
    }
    await audit('success');
    return { ok: true, action };
  } catch (error) {
    await audit('failure', { error: String(error).slice(0, 300) });
    return { ok: false, response: failFrom(error) };
  }
}
