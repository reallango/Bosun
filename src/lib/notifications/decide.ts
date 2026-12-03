/**
 * The phone Approve/Deny path. A link is a bearer capability in the URL: this module validates it, keeps every
 * decision going through `decideRequest` (so all the usual rights checks still apply), and never signs anyone in.
 *
 * Nothing here is reachable without the token. Every failure mode of the token itself (unknown, expired, used,
 * revoked, already decided, channel off) answers the same page with the same status, so the page is no oracle.
 */
import type { TokenPayload } from '@/lib/auth/jwt';
import { findUserById } from '@/lib/auth/session';
import { claimTotpStep, decryptTotpSecret } from '@/lib/auth/mfa';
import { verifyTotp } from '@/lib/auth/totp';
import { logAudit } from '@/lib/audit/logger';
import { rqlite } from '@/lib/db/rqlite-client';
import { getRequest, decideRequest, RequestError, type AccessRequestDto } from '@/lib/access/requests';
import { redactCommandText } from '@/lib/security/redact-command';
import { RateLimiter } from '@/lib/utils/rate-limiter';
import { parseNtfySettings } from './ntfy';
import { getPhoneLink, hashPhoneToken, markPhoneLinksUsed, recordPhoneLinkAttempt, revokePhoneLink, type PhoneLinkRow } from './phone-links';
import {
  renderDecisionPage, renderErrorPage, renderInvalidPage, renderResultPage, type DecideRequestView,
} from './decide-html';

type NtfySettings = ReturnType<typeof parseNtfySettings>;

export const MAX_TOTP_ATTEMPTS = 5;
/** 20 loads/attempts per address per 10 minutes, then a 10-minute lockout. */
export const decideLimiter = new RateLimiter({ maxAttempts: 20, windowMs: 10 * 60 * 1000, lockoutMs: 10 * 60 * 1000 });
/** Requests without a client address share one bucket, so a missing header cannot skip the limit. */
export const UNKNOWN_IP_KEY = 'unknown';

export function decideRateLimited(ip: string | null): boolean {
  return !decideLimiter.consume((ip || '').trim() || UNKNOWN_IP_KEY).allowed;
}

export interface DecideMeta {
  ip: string | null;
  userAgent: string | null;
  origin?: string | null;
}

export interface DecideResult {
  status: number;
  html: string;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{20,128}$/;

async function readSettings(): Promise<NtfySettings> {
  const rows = await rqlite.query("SELECT key, value FROM app_config WHERE key LIKE 'notifications.ntfy.%'");
  const values: Record<string, string> = {};
  for (const [key, value] of rows.values || []) values[String(key)] = value === null ? '' : String(value);
  return parseNtfySettings(values);
}

/** The link when it is still usable, or null for every kind of unusable (no distinction is kept). */
async function usableLink(rawToken: string, settings: NtfySettings): Promise<PhoneLinkRow | null> {
  if (!TOKEN_RE.test(String(rawToken || ''))) return null;
  const link = await getPhoneLink(hashPhoneToken(rawToken));
  if (!link) return null;
  if (link.revoked || link.used_at) return null;
  if (Date.parse(link.expires_at) <= Date.now()) return null;
  if (!settings.enabled) return null;
  return link;
}

/** A payload used only to read the request for display; it grants nothing (the decision re-checks rights). */
function viewerPayload(userId: string, username: string): TokenPayload {
  return { userId, username, role: 'admin', authType: 'session' };
}

async function viewOf(link: PhoneLinkRow): Promise<AccessRequestDto | null> {
  const user = await findUserById(link.decide_as_user_id).catch(() => null);
  const dto = await getRequest(viewerPayload(link.decide_as_user_id, user?.username ?? 'phone link'), link.request_id).catch(() => null);
  return dto && dto.status === 'pending' ? dto : null;
}

function viewFromDto(dto: AccessRequestDto, link: PhoneLinkRow): DecideRequestView {
  return {
    requester: `${dto.requester.name}${dto.requester.type === 'api_key' ? ' (API key)' : ''}`,
    summary: redactCommandText(dto.summary),
    permission_label: dto.permission_label,
    risk: dto.risk,
    server_name: dto.server_name,
    reason: dto.reason ? redactCommandText(dto.reason) : null,
    command: dto.command,
    link_expires_at: link.expires_at,
  };
}

function audit(action: string, status: 'success' | 'failure', meta: DecideMeta, details: Record<string, unknown>): Promise<void> {
  return logAudit({
    action, category: 'notifications', status, ipAddress: meta.ip ?? undefined,
    details: JSON.stringify({ ...details, userAgent: meta.userAgent ? String(meta.userAgent).slice(0, 200) : null }).slice(0, 900),
  }).catch(() => undefined);
}

function tokenHint(rawToken: string): string {
  return hashPhoneToken(rawToken).slice(0, 12);
}

/** GET: show the request and one confirm button. Never decides anything. */
export async function handleDecideGet(rawToken: string, meta: DecideMeta): Promise<DecideResult> {
  const settings = await readSettings();
  const link = await usableLink(rawToken, settings);
  if (!link) {
    await audit('notifications.decide_invalid', 'failure', meta, { token: tokenHint(rawToken) });
    return { status: 404, html: renderInvalidPage() };
  }
  const dto = await viewOf(link);
  if (!dto) {
    await audit('notifications.decide_invalid', 'failure', meta, { token: tokenHint(rawToken), request: link.request_id });
    return { status: 404, html: renderInvalidPage() };
  }
  const user = await findUserById(link.decide_as_user_id).catch(() => null);
  const requireTotp = settings.requireTotp && !!user?.totp_enabled;
  await audit('notifications.decide_view', 'success', meta, { token: tokenHint(rawToken), request: link.request_id, action: link.action });
  return {
    status: 200,
    html: renderDecisionPage({ action: link.action, request: viewFromDto(dto, link), requireTotp }),
  };
}

function originMismatch(settings: NtfySettings, meta: DecideMeta): boolean {
  if (!meta.origin || !settings.publicUrl) return false;
  try {
    return new URL(meta.origin).origin !== new URL(settings.publicUrl).origin;
  } catch {
    return true;
  }
}

/** POST: confirm one decision. The token is single use; using either button revokes both. */
export async function handleDecidePost(rawToken: string, meta: DecideMeta, body: Record<string, unknown>): Promise<DecideResult> {
  const settings = await readSettings();
  const link = await usableLink(rawToken, settings);
  if (!link) {
    await audit('notifications.decide_invalid', 'failure', meta, { token: tokenHint(rawToken) });
    return { status: 404, html: renderInvalidPage() };
  }
  if (originMismatch(settings, meta)) {
    await audit('notifications.decide_invalid', 'failure', meta, { token: tokenHint(rawToken), reason: 'origin' });
    return { status: 403, html: renderErrorPage('This confirmation came from another site. Open the link again from your phone.') };
  }
  const dto = await viewOf(link);
  if (!dto) {
    await audit('notifications.decide_invalid', 'failure', meta, { token: tokenHint(rawToken), request: link.request_id });
    return { status: 404, html: renderInvalidPage() };
  }

  const user = await findUserById(link.decide_as_user_id).catch(() => null);
  if (!user || user.disabled || user.role !== 'admin') {
    await audit('notifications.decide_failed', 'failure', meta, { token: tokenHint(rawToken), request: link.request_id, reason: 'approver-unavailable' });
    return { status: 403, html: renderErrorPage('This approval cannot be completed: the approving account can no longer decide. Open Bosun.') };
  }

  const requireTotp = settings.requireTotp && !!user.totp_enabled;
  if (requireTotp && link.action === 'approve') {
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    let ok = false;
    if (code && user.totp_secret) {
      try {
        const step = verifyTotp(decryptTotpSecret(user.totp_secret), code);
        if (typeof step === 'number') ok = await claimTotpStep(user.id, step);
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      const attempts = await recordPhoneLinkAttempt(link.token_hash);
      await audit('notifications.decide_failed', 'failure', meta, { token: tokenHint(rawToken), request: link.request_id, reason: 'totp' });
      if (attempts >= MAX_TOTP_ATTEMPTS) {
        await revokePhoneLink(link.token_hash);
        return { status: 403, html: renderErrorPage('Too many wrong codes. This link is now revoked. Open Bosun.') };
      }
      return {
        status: 401,
        html: renderDecisionPage({
          action: link.action, request: viewFromDto(dto, link), requireTotp,
          error: `That code is not correct. ${MAX_TOTP_ATTEMPTS - attempts} attempt${MAX_TOTP_ATTEMPTS - attempts === 1 ? '' : 's'} left.`,
        }),
      };
    }
  }

  const approver: TokenPayload = { userId: user.id, username: user.username, role: user.role, authType: 'session' };
  try {
    const decided = await decideRequest(approver, link.request_id, link.action, 'Decided from phone link', meta.ip ?? undefined);
    await markPhoneLinksUsed(link.request_id);
    await audit(link.action === 'approve' ? 'notifications.decide_approve' : 'notifications.decide_deny', 'success', meta, {
      token: tokenHint(rawToken), request: link.request_id, outcome: decided.status,
    });
    const message = link.action === 'deny'
      ? 'The request was denied.'
      : decided.status === 'failed'
        ? 'Approved, but it could not be carried out. Open Bosun to see why.'
        : 'The request was approved.';
    return { status: 200, html: renderResultPage(true, message) };
  } catch (err) {
    if (err instanceof RequestError && (err.status === 404 || err.code === 'NOT_PENDING')) {
      await audit('notifications.decide_invalid', 'failure', meta, { token: tokenHint(rawToken), request: link.request_id });
      return { status: 404, html: renderInvalidPage() };
    }
    const message = err instanceof RequestError ? err.message : 'Something went wrong. Open Bosun to see the request.';
    await audit('notifications.decide_failed', 'failure', meta, { token: tokenHint(rawToken), request: link.request_id, error: message });
    return { status: err instanceof RequestError ? err.status : 500, html: renderErrorPage(message) };
  }
}
