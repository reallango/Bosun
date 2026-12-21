import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { fail, failFrom, ok } from '@/lib/api/response';
import { createSecret, listSecrets } from '@/lib/secrets/store';
import { secretHandle } from '@/lib/secrets/generate';

/** Names, descriptions and policy of the secrets this caller may see. Values are never returned. */
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  try {
    return ok({ secrets: await listSecrets(auth) });
  } catch (error) {
    return failFrom(error);
  }
}

/**
 * Create a secret: generate one (no `value`) or store a value entered by a person. The answer is only the handle,
 * name and length; the value is never echoed back.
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
    });
    return ok({ handle: secretHandle(meta.name), name: meta.name, length: meta.length }, { status: 201 });
  } catch (error) {
    return failFrom(error);
  }
}
