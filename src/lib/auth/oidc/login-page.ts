/**
 * The server-side decision on the login page (guide section 5) and the error
 * texts shown there. Pure functions: the page supplies the request facts.
 */
import { safeNextPath } from './rules';

export const OIDC_FAILED_COOKIE = 'oidc_failed';
export const OIDC_FAILED_MAX_AGE = 5 * 60;
export const OIDC_EMAIL_COOKIE = 'oidc_last_email';
export const OIDC_EMAIL_MAX_AGE = 5 * 60;

export type OidcErrorCode =
  | 'provider' | 'expired' | 'state' | 'exchange' | 'signature' | 'claims'
  | 'email_unverified' | 'ambiguous' | 'no_account' | 'disabled' | 'unavailable';

export const OIDC_ERROR_CODES: readonly OidcErrorCode[] = [
  'provider', 'expired', 'state', 'exchange', 'signature', 'claims',
  'email_unverified', 'ambiguous', 'no_account', 'disabled', 'unavailable',
] as const;

export function isOidcErrorCode(value: unknown): value is OidcErrorCode {
  return typeof value === 'string' && (OIDC_ERROR_CODES as readonly string[]).includes(value);
}

export type LoginPageAction = { kind: 'form' } | { kind: 'redirect'; next: string };

export interface LoginPageInput {
  /** Configured, enabled and not forced off by OIDC_DISABLE. */
  oidcEnabled: boolean;
  oidcOnly: boolean;
  /** A non-empty header with the configured name was present (its value is never read). */
  hintHeaderPresent: boolean;
  /** `?local=1` (or `local` with any value). */
  localRequested: boolean;
  /** `?error=<code>`: the last attempt failed (loop guard, R7). */
  errorPresent: boolean;
  /** The short-lived `oidc_failed` cookie is present. */
  failedCookiePresent: boolean;
  signedIn: boolean;
  next?: string | null;
  /** Browser page loads accept HTML; API/XHR calls must never be redirected. */
  acceptsHtml: boolean;
}

/**
 * Redirect only for a browser page load with no local request, no error and no
 * recent failure. An already signed-in visitor is never redirected (R7).
 */
export function loginPageDecision(input: LoginPageInput): LoginPageAction {
  if (input.signedIn) return { kind: 'form' };
  if (!input.oidcEnabled) return { kind: 'form' };
  if (!input.acceptsHtml) return { kind: 'form' };
  if (input.localRequested || input.errorPresent || input.failedCookiePresent) return { kind: 'form' };
  if (input.oidcOnly || input.hintHeaderPresent) return { kind: 'redirect', next: safeNextPath(input.next) };
  return { kind: 'form' };
}

/** True for a browser page load, false for an API/XHR call that asks for JSON. */
export function acceptsHtml(accept: string | null | undefined): boolean {
  if (!accept) return false;
  const value = accept.toLowerCase();
  return value.includes('text/html') || value.includes('application/xhtml+xml');
}

/** Is a non-empty header with the configured name present? The value is never parsed (R1). */
export function hintHeaderPresent(get: (name: string) => string | null | undefined, headerName: string): boolean {
  if (!headerName) return false;
  const value = get(headerName);
  return typeof value === 'string' && value.trim() !== '';
}

export function loginErrorMessage(code: OidcErrorCode | null | undefined, email?: string | null): string {
  switch (code) {
    case 'provider':
      return 'The identity provider could not be reached or returned an error. Try again, or use a local account.';
    case 'expired':
      return 'This sign-in attempt expired. Try again.';
    case 'state':
      return 'This sign-in attempt could not be verified. Try again.';
    case 'exchange':
      return 'The provider did not accept the sign-in. Try again.';
    case 'signature':
      return "The provider's response could not be verified. Try again.";
    case 'claims':
      return "The provider's response was not valid for this application. Ask your administrator.";
    case 'email_unverified':
      return 'Your provider account has no verified email address, so it cannot be matched to a Bosun account. Ask your administrator.';
    case 'ambiguous':
      return 'More than one Bosun account uses your email address. Ask an administrator to remove the duplicate or link your account.';
    case 'no_account':
      return email
        ? `You signed in as ${email}, but there is no Bosun account for you. Ask your administrator to create an account or grant you permissions.`
        : 'You signed in, but there is no Bosun account for you. Ask your administrator to create an account or grant you permissions.';
    case 'disabled':
      return 'This account cannot sign in. Contact an administrator.';
    case 'unavailable':
      return 'Single sign-on is not available right now. Use a local account.';
    default:
      return '';
  }
}
