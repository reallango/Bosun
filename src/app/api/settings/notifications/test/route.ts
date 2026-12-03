/**
 * POST -> send one sample push with the saved ntfy settings (even while the channel is still disabled, so it can be
 * verified before enabling). Admin only. On failure answers 502 with the ntfy status text, never the credential.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireUserSession, requireRole } from '@/lib/auth/middleware';
import { logAudit } from '@/lib/audit/logger';
import { ok, fail, failFrom } from '@/lib/api/response';
import { decrypt } from '@/lib/crypto/keys';
import { getMasterKey } from '@/lib/secrets';
import { RateLimiter } from '@/lib/utils/rate-limiter';
import { parseNtfySettings, sendNtfy } from '@/lib/notifications/ntfy';
import { readNtfyValues } from '@/lib/notifications/settings';

const limiter = new RateLimiter({ maxAttempts: 10, windowMs: 10 * 60 * 1000, lockoutMs: 0 });

export async function POST(request: NextRequest) {
  const auth = await requireUserSession(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  if (!limiter.consume(auth.userId).allowed) return fail('Too many test pushes, try again later', 429, 'RATE_LIMITED');
  try {
    const settings = parseNtfySettings(await readNtfyValues());
    if (!settings.serverUrl) return fail('Save a server URL first');
    const payload: Record<string, unknown> = {
      topic: settings.topic,
      title: 'Bosun test notification',
      message: 'Phone notifications are working.',
      priority: 3,
      tags: ['test'],
    };
    if (settings.publicUrl) payload.click = `${settings.publicUrl}/settings/notifications`;
    const result = await sendNtfy(settings, payload, { decrypt: (enc: string) => decrypt(enc, getMasterKey()) });
    if (!result.ok) {
      await logAudit({ userId: auth.userId, action: 'config.notifications_test', category: 'config', status: 'failure', details: String(result.error ?? 'failed').slice(0, 500) });
      return fail(`Sending failed: ${result.error ?? 'unknown error'}`, 502, 'NTFY_ERROR');
    }
    await logAudit({ userId: auth.userId, action: 'config.notifications_test', category: 'config', status: 'success', details: 'Test push sent' });
    return ok({ sent: true });
  } catch (error) {
    return failFrom(error);
  }
}
