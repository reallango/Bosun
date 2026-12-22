/**
 * The administrator login a provisioning request may supply either as a plaintext password or as a secret handle.
 *
 * A handle keeps the password out of the request body, the MCP conversation and the job log: it is resolved here,
 * used in memory for the SSH login, and never returned, stored or audited. Only the secret's name and length are
 * recorded.
 */
import type { TokenPayload } from '@/lib/auth/jwt';
import { SecretError, resolveSecretRef } from '@/lib/secrets/store';

export interface ProvisionLoginSource {
  /** The plaintext password from the request, or null when a secret handle was given. */
  literal: string | null;
  /** The handle (`secret:<name>`) or name, or null when a plaintext password was given. */
  secret: string | null;
}

export interface ProvisionLogin {
  /** Used in memory for the SSH login only. */
  password: string;
  /** The secret that supplied the password, for the audit entry; null for a plaintext password. */
  secret: { name: string; length: number } | null;
}

export type ProvisionLoginFailure = { ok: false; status: number; message: string; code: string };
export type ProvisionLoginResult = { ok: true; login: ProvisionLogin } | ProvisionLoginFailure;

/** Exactly one of `admin_password` and `admin_password_secret` must be a non-empty string. */
export function provisionLoginSource(
  body: Record<string, unknown>,
): { ok: true; source: ProvisionLoginSource } | { ok: false; message: string } {
  const literal = typeof body.admin_password === 'string' ? body.admin_password : '';
  const secret = typeof body.admin_password_secret === 'string' ? body.admin_password_secret.trim() : '';
  if ((literal !== '') === (secret !== '')) {
    return { ok: false, message: 'Pass exactly one of admin_password (plaintext) and admin_password_secret (a secret handle or name).' };
  }
  return { ok: true, source: { literal: literal || null, secret: secret || null } };
}

/**
 * Resolve the login for a provisioning request. A secret is resolved through the `server.login` sink with the host
 * being provisioned as the target and the caller as the principal. `serverId` is the existing server record when
 * re-provisioning, so a server-limited secret is accepted only for that same server; a new host has no server id.
 */
export async function resolveProvisionLogin(args: {
  source: ProvisionLoginSource;
  hostname: string;
  serverId: string | null;
  principal: TokenPayload;
  ip?: string;
}): Promise<ProvisionLoginResult> {
  if (args.source.literal !== null) return { ok: true, login: { password: args.source.literal, secret: null } };
  try {
    const resolved = await resolveSecretRef(args.source.secret, {
      sink: 'server.login', serverId: args.serverId, target: args.hostname, principal: args.principal, ip: args.ip,
    });
    return { ok: true, login: { password: resolved.value, secret: { name: resolved.name, length: resolved.length } } };
  } catch (error) {
    if (error instanceof SecretError) {
      return { ok: false, status: error.status, message: error.message, code: error.code };
    }
    return { ok: false, status: 500, message: 'The secret could not be used.', code: 'SECRET_USE_FAILED' };
  }
}
