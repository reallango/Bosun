/**
 * GET /api/auth/oidc/start?next=<path>[&test=1]
 *
 * Begins the authorization-code flow: state, nonce and PKCE (S256), sealed in
 * the single-use `oidc_tx` cookie, then a 302 to the provider. `test=1` needs
 * an administrator session: its callback records that the provider works but
 * never creates a session for that browser tab.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireRole, requireUserSession } from '@/lib/auth/middleware';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { consumeOidcRateLimit } from '@/lib/utils/rate-limiter';
import { clientIp } from '@/lib/auth/session';
import { safeNextPath } from '@/lib/auth/oidc/rules';
import { loadOidcSettings, oidcDisabledByEnv, oidcRedirectUri } from '@/lib/auth/oidc/settings';
import { authorizationUrl, getDiscovery, OidcError, pkceChallenge, randomUrlSafe } from '@/lib/auth/oidc/provider';
import { sealTransaction, transactionCookieOptions, OIDC_TX_COOKIE } from '@/lib/auth/oidc/tx';
import { loginErrorRedirect, oidcDisabledResponse } from '@/lib/auth/oidc/responses';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  if (oidcDisabledByEnv()) return oidcDisabledResponse();

  const ip = clientIp(request);
  const limit = consumeOidcRateLimit(ip);
  if (!limit.allowed) {
    const retryAfterSec = Math.ceil((limit.retryAfterMs ?? 60_000) / 1000);
    return NextResponse.json(
      { error: { message: 'Too many single sign-on attempts. Try again in a minute.', code: 'RATE_LIMITED' } },
      { status: 429, headers: { 'Retry-After': String(retryAfterSec) } },
    );
  }

  const test = request.nextUrl.searchParams.get('test') === '1';
  let actorId: string | undefined;
  if (test) {
    const auth = await requireUserSession(request);
    if (auth instanceof NextResponse) return auth;
    const roleError = requireRole(auth, 'admin');
    if (roleError) return roleError;
    actorId = auth.userId;
  }

  let settings;
  try {
    settings = await loadOidcSettings();
  } catch {
    await logAudit({
      userId: actorId, action: AuditActions.OIDC_START, category: 'auth', status: 'failure',
      details: 'outcome=unavailable stage=settings', ipAddress: ip,
    });
    return loginErrorRedirect('unavailable');
  }
  if (!settings.issuer || !settings.client_id) {
    await logAudit({
      userId: actorId, action: AuditActions.OIDC_START, category: 'auth', status: 'failure',
      details: 'outcome=unavailable reason=incomplete settings', ipAddress: ip,
    });
    return loginErrorRedirect('unavailable');
  }
  if (!test && !settings.enabled) {
    await logAudit({
      userId: actorId, action: AuditActions.OIDC_START, category: 'auth', status: 'failure',
      details: 'outcome=unavailable reason=disabled', ipAddress: ip,
    });
    return loginErrorRedirect('unavailable');
  }

  const redirectUri = await oidcRedirectUri(settings);
  if (!redirectUri) {
    await logAudit({
      userId: actorId, action: AuditActions.OIDC_START, category: 'auth', status: 'failure',
      details: 'outcome=unavailable reason=no public base URL', ipAddress: ip,
    });
    return loginErrorRedirect('unavailable');
  }

  const next = safeNextPath(request.nextUrl.searchParams.get('next') || '/');
  const state = randomUrlSafe(32);
  const nonce = randomUrlSafe(32);
  const verifier = randomUrlSafe(32);

  let discovery;
  try {
    discovery = await getDiscovery(settings.issuer);
  } catch (err) {
    const code = err instanceof OidcError && err.code === 'claims' ? 'claims' : 'provider';
    console.error('[oidc] discovery failed:', err instanceof Error ? err.message : err);
    await logAudit({
      userId: actorId, action: AuditActions.OIDC_START, category: 'auth', status: 'failure',
      details: `outcome=${code} stage=discovery`, ipAddress: ip,
    });
    return loginErrorRedirect(code);
  }

  const target = authorizationUrl({
    discovery,
    clientId: settings.client_id,
    redirectUri,
    scopes: settings.scopes,
    state,
    nonce,
    codeChallenge: pkceChallenge(verifier),
  });

  const tx = await sealTransaction({ state, nonce, code_verifier: verifier, next, test, created_at: Date.now(), ...(actorId ? { actor_id: actorId } : {}) });
  const response = NextResponse.redirect(target, 302);
  response.cookies.set(OIDC_TX_COOKIE, tx, transactionCookieOptions());
  response.headers.set('Cache-Control', 'no-store');
  await logAudit({
    userId: actorId, action: AuditActions.OIDC_START, category: 'auth', status: 'success',
    details: test ? 'test sign-in started' : 'sign-in started', ipAddress: ip,
  });
  return response;
}
