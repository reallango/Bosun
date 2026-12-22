/**
 * Shared responses for the OIDC routes: the 404 when the recovery switch is
 * on, the redirect to /login with an error code (and the loop-guard cookie),
 * and the small success page that sets the Strict session cookies.
 */
import { NextResponse } from 'next/server';
import {
  OIDC_EMAIL_COOKIE, OIDC_EMAIL_MAX_AGE, OIDC_FAILED_COOKIE, OIDC_FAILED_MAX_AGE, type OidcErrorCode,
} from './login-page';
import { clearTransactionCookie } from './tx';

function cookieBase() {
  return {
    httpOnly: true,
    secure: process.env.COOKIE_SECURE === 'true',
    sameSite: 'lax' as const,
  };
}

/** Remove the loop-guard cookie after a success or a test. */
export function clearFailedCookie(response: NextResponse): void {
  response.cookies.set(OIDC_FAILED_COOKIE, '', { ...cookieBase(), path: '/', maxAge: 0 });
}

/** OIDC_DISABLE=1: behave as if the feature is not there. */
export function oidcDisabledResponse(): NextResponse {
  return NextResponse.json(
    { error: { message: 'Single sign-on is disabled on this server', code: 'OIDC_DISABLED' } },
    { status: 404, headers: { 'Cache-Control': 'no-store' } },
  );
}

/**
 * Every failure ends on the login page with an error code, plus `oidc_failed`
 * for five minutes so a reload or back button does not start the redirect
 * again (R7). `email` is only for the no-account and ambiguous messages and is
 * read back by the login page server-side (React escapes it).
 */
export function loginErrorRedirect(code: OidcErrorCode, options: { email?: string | null; clearTx?: boolean } = {}): NextResponse {
  const response = new NextResponse(null, {
    status: 302,
    headers: { location: `/login?error=${encodeURIComponent(code)}`, 'Cache-Control': 'no-store' },
  });
  response.cookies.set(OIDC_FAILED_COOKIE, '1', { ...cookieBase(), path: '/', maxAge: OIDC_FAILED_MAX_AGE });
  if (options.email) {
    response.cookies.set(OIDC_EMAIL_COOKIE, String(options.email).slice(0, 254), {
      ...cookieBase(), path: '/login', maxAge: OIDC_EMAIL_MAX_AGE,
    });
  }
  if (options.clearTx) clearTransactionCookie(response);
  return response;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The cross-site return cannot carry a SameSite=Strict session cookie on a 302
 * to the app. Answer 200 with this page instead: the Set-Cookie headers land
 * on this response, then the browser navigates same-site (meta refresh and
 * location.replace), where the cookie is sent (guide 6.2 step 9).
 */
export function navigationPage(next: string, title: string, bodyHtml: string, options: { redirect?: boolean } = {}): NextResponse {
  const safeNext = escapeHtml(next);
  const scriptNext = JSON.stringify(next).replace(/</g, '\\u003c');
  const redirect = options.redirect !== false;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${redirect ? `<meta http-equiv="refresh" content="0;url=${safeNext}">` : ''}
<title>${escapeHtml(title)}</title>
<style>body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1220;color:#e6edf7}main{max-width:34rem;padding:2rem;text-align:center}a{color:#7cc4ff}code{background:#16233a;padding:.1rem .3rem;border-radius:.25rem}</style>
</head><body><main>${bodyHtml}<p><a href="${safeNext}">Continue</a></p></main>
${redirect ? `<script>location.replace(${scriptNext});</script>` : ''}
</body></html>`;
  return new NextResponse(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

/** The test-sign-in result page (no session is created for the admin's tab). */
export function testResultPage(email: string | null, sub: string, linked: boolean): NextResponse {
  const who = email ? `<p>Signed in at the provider as <strong>${escapeHtml(email)}</strong> (<code>${escapeHtml(sub)}</code>).</p>` : '';
  const link = linked
    ? '<p>This provider account is linked to your Bosun account.</p>'
    : '<p>This provider account is not linked to a Bosun account yet. The first normal sign-in links it when exactly one account uses the same verified email.</p>';
  const response = navigationPage('/settings', 'Provider login works', `<h1>The provider login works.</h1>${who}${link}
<p>You may now enable single sign-on, and OIDC-only mode once you have confirmed the local fallback still works.</p>`, { redirect: false });
  return response;
}
