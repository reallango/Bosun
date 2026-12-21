import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth, requireUserSession } from '@/lib/auth/middleware';
import { fail, failFrom, ok } from '@/lib/api/response';
import { deleteSecret, revealSecret, setSecretGroupShare, setSecretSinkGrant, updateSecretExpiry } from '@/lib/secrets/store';

/** A catch-all: a secret name may contain slashes (`vm/test-win11/bosun-test`). */
function secretName(params: { name?: string[] }): string {
  return (params.name ?? []).join('/');
}

/**
 * Delete a secret. The principal that created it may delete it with `secrets.use` for its scope; anyone else needs
 * `secrets.manage`. A secret with slashes in its name is addressed through this catch-all.
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ name: string[] }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  if (body.confirm !== true) return fail('Confirmation required: send confirm: true', 400, 'CONFIRM_REQUIRED');
  try {
    const meta = await deleteSecret(secretName(await params), auth, clientIp(request) ?? undefined);
    return ok({ deleted: meta.name });
  } catch (error) {
    return failFrom(error);
  }
}

/**
 * Change or remove a secret's expiry. The creator may do it with `secrets.use` for the secret's scope; anyone else
 * needs `secrets.manage`. `expires_in_hours` is 1..8760, or null to remove the expiry. Works before expiry and during
 * the grace period (restore). Audited as `secret.update`.
 *
 * The same route grants or revokes a time-limited sink: `{ grant_sink, hours }` (1..24) or `{ revoke_sink }`. Only a signed-in
 * person with `secrets.manage` may; an API key is refused.
 *
 * `{ use_group: "<name or id>" }` shares the secret with one permission group, and `{ use_group: null }` stops sharing.
 * The creator with `secrets.use`, or anyone with `secrets.manage`, may do it; an API key must belong to the group.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ name: string[] }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (body && Object.prototype.hasOwnProperty.call(body, 'use_group')) {
    try {
      const name = secretName(await params);
      return ok(await setSecretGroupShare(name, body.use_group, auth, clientIp(request) ?? undefined));
    } catch (error) {
      return failFrom(error);
    }
  }
  // `{ grant_sink: "terminal.send", hours: 1 }` or `{ revoke_sink: "terminal.send" }`: a person with secrets.manage only.
  if (body && (body.grant_sink !== undefined || body.revoke_sink !== undefined)) {
    try {
      const name = secretName(await params);
      const ip = clientIp(request) ?? undefined;
      if (body.revoke_sink !== undefined) return ok(await setSecretSinkGrant(name, body.revoke_sink, null, auth, ip));
      return ok(await setSecretSinkGrant(name, body.grant_sink, typeof body.hours === 'number' ? body.hours : Number(body.hours ?? 1), auth, ip));
    } catch (error) {
      return failFrom(error);
    }
  }
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'expires_in_hours')) {
    return fail('expires_in_hours is required: a whole number from 1 to 8760, or null to remove the expiry', 400, 'INVALID_PARAMS');
  }
  try {
    return ok(await updateSecretExpiry(secretName(await params), body.expires_in_hours, auth, clientIp(request) ?? undefined));
  } catch (error) {
    return failFrom(error);
  }
}

/**
 * Reveal a value to a signed-in user. The route is `/api/secrets/<name>/reveal`; the catch-all must be the last
 * Next.js segment, so the trailing `reveal` is recognised here. API keys are refused by `requireUserSession` (and
 * again by the service), and the reveal is audited as `secret.reveal`.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ name: string[] }> }) {
  const parts = (await params).name;
  if (parts[parts.length - 1] !== 'reveal') return fail('Not found', 404, 'NOT_FOUND');
  const auth = await requireUserSession(request);
  if (auth instanceof NextResponse) return auth;
  try {
    return ok(await revealSecret(parts.slice(0, -1).join('/'), auth, clientIp(request) ?? undefined));
  } catch (error) {
    return failFrom(error);
  }
}
