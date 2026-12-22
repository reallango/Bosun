import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireRole, requireUserSession } from '@/lib/auth/middleware';
import { fail, failFrom, ok } from '@/lib/api/response';
import { createStandingGrant, listStandingGrants } from '@/lib/secrets/standing';

/**
 * Standing grants for grant-only sinks: a person with Full access says, in advance, that a permission group may use
 * `terminal.send` for secrets whose name matches a pattern, for up to 30 days. Full access, signed-in people only; an
 * API key can never create or list one (an agent sees its own grants through the `secret_standing_grants_list` tool).
 * A grant never carries a value.
 */
export async function GET(request: NextRequest) {
  const auth = await requireUserSession(request);
  if (auth instanceof NextResponse) return auth;
  const denied = requireRole(auth, 'admin');
  if (denied) return denied;
  try {
    return ok({ grants: await listStandingGrants() });
  } catch (error) {
    return failFrom(error);
  }
}

/**
 * Create a standing grant: `{ group, sink, name_pattern, server_id?, days }`. `group` is a permission group name or
 * id, `sink` must be a grant-only sink, `name_pattern` is a secret-name glob (not a bare `*`), `server_id` optionally
 * limits it to one server, and `days` is 1..30. Audited as `secret.standing_grant_create`.
 */
export async function POST(request: NextRequest) {
  const auth = await requireUserSession(request);
  if (auth instanceof NextResponse) return auth;
  const denied = requireRole(auth, 'admin');
  if (denied) return denied;
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return fail('A JSON body is required', 400, 'INVALID_PARAMS');
  try {
    const grant = await createStandingGrant({
      principal: auth, ip: clientIp(request) ?? undefined,
      group: body.group, sink: body.sink, namePattern: body.name_pattern, serverId: body.server_id, days: body.days,
    });
    return ok({ grant }, { status: 201 });
  } catch (error) {
    return failFrom(error);
  }
}
