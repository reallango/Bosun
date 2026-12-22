import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { fail, failFrom, ok } from '@/lib/api/response';
import { createSecret, deleteSecretsByInstance, listSecrets } from '@/lib/secrets/store';
import { secretHandle } from '@/lib/secrets/generate';

/**
 * Names, descriptions and policy of the secrets this caller may see. Values are never returned. `?instance=<id>` lists
 * only the secrets labelled with that test-lab instance id; a secret of another instance is never named.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    const instance = new URL(request.url).searchParams.get('instance');
    return ok({ secrets: await listSecrets(auth, { instance }) });
  } catch (error) {
    return failFrom(error);
  }
}

/**
 * Create a secret: generate one (no `value`) or store a value entered by a person. The answer is only the handle,
 * name and length; the value is never echoed back. `instance` labels the secret with a test-lab instance id; the label
 * never changes who may use it.
 */
export async function POST(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return fail('A JSON body is required', 400, 'INVALID_PARAMS');
  try {
    const meta = await createSecret({
      principal: auth, ip: clientIp(request) ?? undefined,
      name: body.name, value: body.value, length: body.length, charset: body.charset,
      serverId: body.server_id, description: body.description,
      useBy: body.use_by, useGroup: body.use_group, maxUses: body.max_uses, notifyOnUse: body.notify_on_use, expiresInHours: body.expires_in_hours,
      instance: body.instance,
    });
    return ok({ handle: secretHandle(meta.name), name: meta.name, length: meta.length }, { status: 201 });
  } catch (error) {
    return failFrom(error);
  }
}

/**
 * Delete every secret labelled with one instance (`?instance=<id>`), for a test-lab teardown. The instance is required:
 * this route never deletes every secret. The existing delete rule applies per secret (its creator with `secrets.use`
 * for its scope, or anyone with `secrets.manage`), so the answer reports how many were deleted and how many were skipped
 * without naming a secret the caller may not delete. Each deletion is audited as `secret.delete` with `instance_id`.
 */
export async function DELETE(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const instance = new URL(request.url).searchParams.get('instance');
  if (!instance) return fail('instance is required: this route never deletes every secret', 400, 'INVALID_PARAMS');
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  if (body.confirm !== true) return fail('Confirmation required: send confirm: true', 400, 'CONFIRM_REQUIRED');
  try {
    return ok(await deleteSecretsByInstance(instance, auth, clientIp(request) ?? undefined));
  } catch (error) {
    return failFrom(error);
  }
}
