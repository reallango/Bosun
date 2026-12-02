import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { hasPermission } from '@/lib/permissions/authorize';
import { fail, ok } from '@/lib/api/response';
import { logAudit } from '@/lib/audit/logger';
import { getDisplaySession, sessionEndpoint, sessionUsable } from '@/lib/display/session';
import { getDisplayManager } from '@/lib/display/manager';

function intField(body: Record<string, unknown>, name: string, min: number, max: number): number {
  const n = Number(body[name]);
  if (!Number.isFinite(n)) throw new Error(`${name} is required`);
  const v = Math.round(n);
  if (v < min || v > max) throw new Error(`${name} must be between ${min} and ${max}`);
  return v;
}

function textField(body: Record<string, unknown>, name: string, max: number): string {
  const v = body[name];
  if (typeof v !== 'string' || !v.length) throw new Error(`${name} is required`);
  if (v.length > max) throw new Error(`${name} may be at most ${max} characters`);
  return v;
}

/** Input from the snapshot console page. It uses the same session, permission and audit rules as the MCP tools. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ sessionId: string }> }) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { sessionId } = await params;
  const session = await getDisplaySession(sessionId);
  if (!session || !sessionUsable(session, String(auth.userId))) {
    return fail('This console session has expired or belongs to someone else. Open the console again.', 404, 'DISPLAY_SESSION_NOT_FOUND');
  }
  if (!(await hasPermission(auth, session.permission, session.serverId))) {
    return fail('Not permitted: the console permission for this server is no longer held.', 403, 'FORBIDDEN');
  }
  if (session.protocol !== 'snapshot') return fail('This console is not a snapshot display.', 400, 'NOT_SNAPSHOT');
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body.action !== 'string') return fail('action is required', 400, 'INVALID_PARAMS');
  const action = body.action;
  try {
    const driver = await getDisplayManager().driver({
      principal: String(auth.userId), serverId: session.serverId, vmId: session.vmId, endpoint: sessionEndpoint(session),
    });
    let details = '';
    switch (action) {
      case 'click': {
        const x = intField(body, 'x', 0, 100000);
        const y = intField(body, 'y', 0, 100000);
        const button = body.button === 'right' || body.button === 'middle' ? body.button : 'left';
        const double = body.double === true;
        await driver.click(x, y, button, double);
        details = `click ${button}${double ? ' (double)' : ''} at ${x},${y}`;
        break;
      }
      case 'move': {
        const x = intField(body, 'x', 0, 100000);
        const y = intField(body, 'y', 0, 100000);
        await driver.move(x, y);
        details = `move to ${x},${y}`;
        break;
      }
      case 'scroll': {
        const x = intField(body, 'x', 0, 100000);
        const y = intField(body, 'y', 0, 100000);
        const dy = intField(body, 'dy', -100, 100);
        await driver.scroll(x, y, dy);
        details = `scroll ${dy} at ${x},${y}`;
        break;
      }
      case 'type': {
        const text = textField(body, 'text', 4000);
        await driver.type(text);
        details = `type ${text.length} characters`;
        break;
      }
      case 'key': {
        const keys = textField(body, 'keys', 200);
        await driver.key(keys);
        details = `keys ${keys}`;
        break;
      }
      case 'vk': {
        if (!driver.vk) throw new Error('This display does not support raw key events.');
        const vk = intField(body, 'vk', 1, 255);
        const down = body.down === true;
        await driver.vk(vk, down);
        details = `vk ${vk} ${down ? 'down' : 'up'}`;
        break;
      }
      case 'ctrl-alt-del':
        await driver.ctrlAltDel();
        details = 'ctrl+alt+delete';
        break;
      default:
        return fail(`Unknown input action: ${action}`, 400, 'INVALID_PARAMS');
    }
    await logAudit({
      userId: auth.userId, serverId: session.serverId, action: 'display.input', status: 'success',
      details: `${session.vmId}: ${details}`.slice(0, 500), ipAddress: clientIp(request) ?? undefined,
    });
    return ok({ success: true });
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'The input failed.', 502, 'DISPLAY_INPUT_FAILED');
  }
}
