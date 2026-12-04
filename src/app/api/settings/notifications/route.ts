/**
 * Phone notifications through ntfy (admin only).
 *
 * GET -> the settings, never the saved token or password (only has_token / has_password).
 * PUT <- any of { enabled, server_url, topic, auth_type, token, clear_token, username, password, clear_password,
 *         public_url, decide_as_user_id, require_totp, events }.
 * Secrets are encrypted with the master key and stored in app_config like the SMTP password.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireUserSession, requireRole } from '@/lib/auth/middleware';
import { setConfig } from '@/lib/db/migrations';
import { encrypt } from '@/lib/crypto/keys';
import { getMasterKey } from '@/lib/secrets';
import { logAudit } from '@/lib/audit/logger';
import { ok, fail, failFrom } from '@/lib/api/response';
import { rqlite } from '@/lib/db/rqlite-client';
import { parseEvents, TOPIC_RE } from '@/lib/notifications/ntfy';
import { readNtfyValues, ntfySnapshot } from '@/lib/notifications/settings';
import { revokeAllPhoneLinks } from '@/lib/notifications/phone-links';

const EVENT_KEYS = ['access_requests', 'access_decisions', 'alerts', 'server_status', 'bosun_updates', 'widget_updates', 'task_failures'] as const;

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function validHttpUrl(value: string): boolean {
  try {
    return /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
}

function validHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export async function GET(request: NextRequest) {
  const auth = await requireUserSession(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  try {
    return ok(await ntfySnapshot(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failFrom(error);
  }
}

export async function PUT(request: NextRequest) {
  const auth = await requireUserSession(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  try {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return fail('Expected a JSON body', 400, 'INVALID_BODY');
    const current = await readNtfyValues();
    const updates: Array<[string, string]> = [];
    const changed: string[] = [];

    if (body.server_url !== undefined) {
      const url = str(body.server_url).replace(/\/+$/, '');
      if (url && !validHttpUrl(url)) return fail('Server URL must start with http:// or https://');
      updates.push(['notifications.ntfy.server_url', url]);
    }
    if (body.topic !== undefined) {
      const topic = str(body.topic) || 'Bosun';
      if (!TOPIC_RE.test(topic)) return fail('Topic must be 1-64 letters, digits, dashes or underscores');
      updates.push(['notifications.ntfy.topic', topic]);
    }
    if (body.auth_type !== undefined) {
      if (body.auth_type !== 'token' && body.auth_type !== 'user') return fail('Authentication must be an access token or a username and password');
      updates.push(['notifications.ntfy.auth_type', String(body.auth_type)]);
    }
    if (body.username !== undefined) {
      const username = str(body.username);
      if (username.length > 254 || /[\r\n:]/.test(username)) return fail('Invalid username');
      updates.push(['notifications.ntfy.username', username]);
    }
    if (body.public_url !== undefined) {
      const url = str(body.public_url).replace(/\/+$/, '');
      if (url && !validHttpsUrl(url)) return fail('The public address must be an https:// URL');
      updates.push(['notifications.ntfy.public_url', url]);
    }
    if (body.decide_as_user_id !== undefined) {
      const id = str(body.decide_as_user_id);
      if (id) {
        const u = await rqlite.query("SELECT role, disabled FROM users WHERE id = ?", [id]);
        const row = u.values?.[0];
        if (!row || String(row[0]) !== 'admin' || Number(row[1]) === 1) return fail('Approvals must be decided as an enabled Full access user');
      }
      updates.push(['notifications.ntfy.decide_as_user_id', id]);
    }
    if (body.require_totp !== undefined) {
      updates.push(['notifications.ntfy.require_totp', body.require_totp === true ? 'true' : 'false']);
    }
    if (body.events !== undefined) {
      if (!body.events || typeof body.events !== 'object' || Array.isArray(body.events)) return fail('events must be an object');
      const incoming = body.events as Record<string, unknown>;
      const events = parseEvents(current['notifications.ntfy.events']) as Record<string, boolean | string>;
      for (const key of EVENT_KEYS) if (typeof incoming[key] === 'boolean') events[key] = incoming[key] as boolean;
      if (incoming.min_severity !== undefined) {
        if (incoming.min_severity !== 'warning' && incoming.min_severity !== 'critical') return fail('Minimum severity must be warning or critical');
        events.min_severity = incoming.min_severity;
      }
      updates.push(['notifications.ntfy.events', JSON.stringify(events)]);
    }
    if (body.clear_token === true) {
      updates.push(['notifications.ntfy.token_enc', '']);
      changed.push('token cleared');
    } else if (typeof body.token === 'string' && body.token !== '') {
      if (body.token.length > 4096) return fail('Access token too long');
      updates.push(['notifications.ntfy.token_enc', encrypt(body.token, getMasterKey())]);
      changed.push('token set');
    }
    if (body.clear_password === true) {
      updates.push(['notifications.ntfy.password_enc', '']);
      changed.push('password cleared');
    } else if (typeof body.password === 'string' && body.password !== '') {
      if (body.password.length > 1024) return fail('Password too long');
      updates.push(['notifications.ntfy.password_enc', encrypt(body.password, getMasterKey())]);
      changed.push('password set');
    }
    if (body.enabled !== undefined) {
      const enabled = body.enabled === true || body.enabled === 'true';
      updates.push(['notifications.ntfy.enabled', enabled ? 'true' : 'false']);
    }

    // Validate the result, not just the patch.
    const merged: Record<string, string> = { ...current };
    for (const [k, v] of updates) merged[k] = v;
    const enabling = merged['notifications.ntfy.enabled'] === 'true';
    const wasEnabled = current['notifications.ntfy.enabled'] === 'true';
    if (enabling) {
      if (!validHttpUrl(merged['notifications.ntfy.server_url'] || '')) return fail('A valid http(s) server URL is required to enable phone notifications');
      if (!validHttpsUrl(merged['notifications.ntfy.public_url'] || '')) return fail('A valid https public address is required to enable phone notifications');
      if (!merged['notifications.ntfy.decide_as_user_id']) return fail('Choose who approvals are decided as before enabling');
      if (merged['notifications.ntfy.auth_type'] === 'user') {
        if (!merged['notifications.ntfy.username'] || !merged['notifications.ntfy.password_enc']) return fail('A username and password are required with that authentication mode');
      } else if (!merged['notifications.ntfy.token_enc']) {
        return fail('An access token is required with that authentication mode');
      }
    }

    for (const [key, value] of updates) await setConfig(key, value);
    changed.push(...updates.filter(([k]) => !k.endsWith('_enc')).map(([k]) => k.replace('notifications.ntfy.', '')));
    if (wasEnabled && !enabling) {
      await revokeAllPhoneLinks();
      changed.push('outstanding phone links revoked');
    }
    await logAudit({
      userId: auth.userId, action: 'config.notifications_update', category: 'config', status: 'success',
      details: `Phone notifications: ${changed.join(', ')}`.slice(0, 1000),
    });
    return ok(await ntfySnapshot());
  } catch (error) {
    return failFrom(error);
  }
}
