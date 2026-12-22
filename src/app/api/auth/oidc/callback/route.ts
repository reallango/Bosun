/**
 * GET /api/auth/oidc/callback
 *
 * The provider returns here with `code` and `state`. Every check in guide 6.2
 * runs in order and stops at the first failure: single-use sealed transaction,
 * constant-time state, code exchange, full ID token verification (R2/R3),
 * then the account mapping. Nothing from the hint header is read here.
 */
import { NextRequest, NextResponse } from 'next/server';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { decrypt } from '@/lib/crypto/keys';
import { getMasterKey } from '@/lib/secrets';
import { setConfig } from '@/lib/db/migrations';
import { consumeOidcRateLimit } from '@/lib/utils/rate-limiter';
import { applySessionCookies, clientIp, establishSession } from '@/lib/auth/session';
import { timingSafeEqualString } from '@/lib/auth/oidc/rules';
import { loadOidcSettings, oidcDisabledByEnv, oidcRedirectUri, type OidcSettings } from '@/lib/auth/oidc/settings';
import { exchangeCode, getDiscovery, OidcError, verifyIdToken, type VerifiedIdentity } from '@/lib/auth/oidc/provider';
import { isIdentityLinked, mapIdentity, type IdentityOutcome } from '@/lib/auth/oidc/identity';
import { clearTransactionCookie, OIDC_TX_COOKIE, unsealTransaction } from '@/lib/auth/oidc/tx';
import {
  clearFailedCookie, loginErrorRedirect, navigationPage, oidcDisabledResponse, testResultPage,
} from '@/lib/auth/oidc/responses';
import type { OidcErrorCode } from '@/lib/auth/oidc/login-page';

export const dynamic = 'force-dynamic';

/** Provider data in audit details: one line, no control characters, bounded. */
function auditText(value: string | null | undefined): string {
  return String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 254);
}

async function failure(code: OidcErrorCode, ip: string, details: { sub?: string; stage?: string; email?: string | null; userId?: string } = {}): Promise<NextResponse> {
  const extra = [
    details.stage ? `stage=${details.stage}` : '',
    details.sub ? `sub=${auditText(details.sub)}` : '',
    details.email ? `email=${auditText(details.email)}` : '',
  ].filter(Boolean).join(' ');
  await logAudit({
    userId: details.userId,
    action: AuditActions.OIDC_LOGIN_FAILED,
    category: 'auth',
    status: 'failure',
    details: `outcome=${code}${extra ? ` ${extra}` : ''}`.slice(0, 1000),
    ipAddress: ip,
  });
  return loginErrorRedirect(code, {
    email: code === 'no_account' || code === 'ambiguous' ? details.email : null,
    clearTx: true,
  });
}

function claimsError(err: unknown): OidcErrorCode {
  if (err instanceof OidcError) {
    if (err.code === 'signature' || err.code === 'claims' || err.code === 'exchange') return err.code;
  }
  return 'provider';
}

export async function GET(request: NextRequest) {
  if (oidcDisabledByEnv()) return oidcDisabledResponse();

  const ip = clientIp(request);
  const limit = consumeOidcRateLimit(ip);
  if (!limit.allowed) return failure('unavailable', ip, { stage: 'rate-limit' });

  const params = request.nextUrl.searchParams;
  if (params.get('error')) {
    // Server-side only; never echoed to the page.
    console.error('[oidc] provider returned an error:', String(params.get('error')).slice(0, 100), String(params.get('error_description') || '').slice(0, 300));
    return failure('provider', ip, { stage: 'authorization' });
  }

  const tx = await unsealTransaction(request.cookies.get(OIDC_TX_COOKIE)?.value);
  if (!tx) return failure('expired', ip, { stage: 'transaction' });

  if (!timingSafeEqualString(params.get('state') || '', tx.state)) return failure('state', ip, { stage: 'state' });
  const code = params.get('code') || '';
  if (!code) return failure('exchange', ip, { stage: 'code' });

  let settings: OidcSettings;
  try {
    settings = await loadOidcSettings();
  } catch {
    return failure('unavailable', ip, { stage: 'settings' });
  }
  if (!settings.enabled || !settings.issuer || !settings.client_id) return failure('unavailable', ip, { stage: 'settings' });
  const redirectUri = await oidcRedirectUri(settings);
  if (!redirectUri) return failure('unavailable', ip, { stage: 'settings' });

  let discovery;
  try {
    discovery = await getDiscovery(settings.issuer);
  } catch (err) {
    console.error('[oidc] discovery failed:', err instanceof Error ? err.message : err);
    return failure(claimsError(err), ip, { stage: 'discovery' });
  }

  let clientSecret = '';
  try {
    clientSecret = settings.client_secret_enc ? decrypt(settings.client_secret_enc, getMasterKey()) : '';
  } catch {
    return failure('unavailable', ip, { stage: 'secret' });
  }

  let idToken: string;
  try {
    idToken = await exchangeCode({
      discovery, clientId: settings.client_id, clientSecret, code, redirectUri, codeVerifier: tx.code_verifier,
    });
  } catch (err) {
    console.error('[oidc] code exchange failed:', err instanceof Error ? err.message : err);
    return failure('exchange', ip, { stage: 'exchange' });
  }

  let claims: VerifiedIdentity;
  try {
    claims = await verifyIdToken({ issuer: settings.issuer, clientId: settings.client_id, idToken, nonce: tx.nonce });
  } catch (err) {
    const code = claimsError(err);
    console.error('[oidc] ID token rejected:', err instanceof Error ? err.message : err);
    return failure(code, ip, { stage: 'id-token' });
  }

  if (tx.test) {
    const now = new Date().toISOString();
    await setConfig('oidc.test_ok_at', now);
    await setConfig('oidc.test_issuer', settings.issuer);
    await setConfig('oidc.test_client_id', settings.client_id);
    await setConfig('oidc.test_email', claims.email || '');
    await setConfig('oidc.test_sub', claims.sub);
    await logAudit({
      userId: tx.actor_id, action: AuditActions.OIDC_TEST, category: 'auth', status: 'success',
      details: `outcome=test_ok sub=${auditText(claims.sub)}${claims.email ? ` email=${auditText(claims.email)}` : ''}`.slice(0, 1000),
      ipAddress: ip,
    });
    let linked = false;
    try {
      linked = await isIdentityLinked(claims.iss, claims.sub);
    } catch (err) {
      console.error('[oidc] test link check failed:', err instanceof Error ? err.message : err);
    }
    const response = testResultPage(claims.email, claims.sub, linked);
    clearTransactionCookie(response);
    clearFailedCookie(response);
    return response;
  }

  let outcome: IdentityOutcome;
  try {
    outcome = await mapIdentity(claims);
  } catch (err) {
    console.error('[oidc] account mapping failed:', err instanceof Error ? err.message : err);
    return failure('unavailable', ip, { sub: claims.sub, stage: 'mapping' });
  }

  if (outcome.kind === 'success') {
    const tokens = await establishSession(request, outcome.user, `method=oidc outcome=success sub=${auditText(claims.sub)}`);
    if (outcome.linked) {
      await logAudit({
        userId: outcome.user.id, action: AuditActions.OIDC_LINK, category: 'auth', status: 'success',
        details: `linked sub=${auditText(claims.sub)}${claims.email ? ` email=${auditText(claims.email)}` : ''}`.slice(0, 1000), ipAddress: ip,
      });
    }
    const response = navigationPage(tx.next, 'Signing you in',
      '<h1>Signing you in…</h1><p>Your session is ready. If nothing happens, use the link below.</p>');
    applySessionCookies(response, tokens);
    clearTransactionCookie(response);
    clearFailedCookie(response);
    return response;
  }

  if (outcome.kind === 'disabled') {
    return failure('disabled', ip, { sub: claims.sub, userId: outcome.user?.id });
  }
  if (outcome.kind === 'email_unverified') return failure('email_unverified', ip, { sub: claims.sub });
  if (outcome.kind === 'ambiguous') return failure('ambiguous', ip, { sub: claims.sub, email: claims.email });
  return failure('no_account', ip, { sub: claims.sub, email: outcome.email });
}
