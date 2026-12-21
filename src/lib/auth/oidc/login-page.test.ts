import { describe, expect, it } from 'vitest';
import {
  acceptsHtml, hintHeaderPresent, isOidcErrorCode, loginErrorMessage, loginPageDecision, OIDC_ERROR_CODES, type LoginPageInput,
} from './login-page';

const base: LoginPageInput = {
  oidcEnabled: true,
  oidcOnly: false,
  hintHeaderPresent: false,
  localRequested: false,
  errorPresent: false,
  failedCookiePresent: false,
  signedIn: false,
  next: '/servers',
  acceptsHtml: true,
};

describe('the login page decision (guide section 5)', () => {
  it('shows the form when OIDC is off', () => {
    expect(loginPageDecision({ ...base, oidcEnabled: false })).toEqual({ kind: 'form' });
  });

  it('redirects when the hint header is present', () => {
    expect(loginPageDecision({ ...base, hintHeaderPresent: true })).toEqual({ kind: 'redirect', next: '/servers' });
  });

  it('redirects in OIDC-only mode even without the hint', () => {
    expect(loginPageDecision({ ...base, oidcOnly: true })).toEqual({ kind: 'redirect', next: '/servers' });
  });

  it('shows the form with no hint and not OIDC-only', () => {
    expect(loginPageDecision(base)).toEqual({ kind: 'form' });
  });

  it('never redirects after a failure or for ?local=1 or ?error= (loop guard, R7)', () => {
    expect(loginPageDecision({ ...base, oidcOnly: true, hintHeaderPresent: true, localRequested: true })).toEqual({ kind: 'form' });
    expect(loginPageDecision({ ...base, oidcOnly: true, hintHeaderPresent: true, errorPresent: true })).toEqual({ kind: 'form' });
    expect(loginPageDecision({ ...base, oidcOnly: true, hintHeaderPresent: true, failedCookiePresent: true })).toEqual({ kind: 'form' });
  });

  it('never redirects an already signed-in visitor', () => {
    expect(loginPageDecision({ ...base, signedIn: true, oidcOnly: true, hintHeaderPresent: true })).toEqual({ kind: 'form' });
  });

  it('never redirects an API/XHR call that does not accept HTML', () => {
    expect(loginPageDecision({ ...base, acceptsHtml: false, oidcOnly: true, hintHeaderPresent: true })).toEqual({ kind: 'form' });
  });

  it('validates the next path it carries', () => {
    expect(loginPageDecision({ ...base, oidcOnly: true, next: '//evil.example' })).toEqual({ kind: 'redirect', next: '/' });
    expect(loginPageDecision({ ...base, oidcOnly: true, next: 'https://evil.example' })).toEqual({ kind: 'redirect', next: '/' });
  });
});

describe('acceptsHtml', () => {
  it('recognises browser page loads only', () => {
    expect(acceptsHtml('text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8')).toBe(true);
    expect(acceptsHtml('*/*')).toBe(false);
    expect(acceptsHtml(null)).toBe(false);
    expect(acceptsHtml('application/json')).toBe(false);
    expect(acceptsHtml('application/json, text/plain, */*')).toBe(false);
  });
});

describe('hintHeaderPresent (R1: presence only)', () => {
  const headers = (values: Record<string, string>) => (name: string) => values[name.toLowerCase()] ?? null;

  it('is true only for a non-empty header with the configured name', () => {
    expect(hintHeaderPresent(headers({ 'cf-access-jwt-assertion': 'anything' }), 'Cf-Access-Jwt-Assertion')).toBe(true);
    expect(hintHeaderPresent(headers({ 'cf-access-jwt-assertion': '   ' }), 'Cf-Access-Jwt-Assertion')).toBe(false);
    expect(hintHeaderPresent(headers({ 'x-forwarded-auth': 'yes' }), 'Cf-Access-Jwt-Assertion')).toBe(false);
    expect(hintHeaderPresent(headers({ 'x-forwarded-auth': 'yes' }), 'X-Forwarded-Auth')).toBe(true);
  });

  it('is off when the setting is empty', () => {
    expect(hintHeaderPresent(headers({ 'cf-access-jwt-assertion': 'anything' }), '')).toBe(false);
  });
});

describe('error messages', () => {
  it('has a message for every code', () => {
    for (const code of OIDC_ERROR_CODES) {
      expect(isOidcErrorCode(code)).toBe(true);
      expect(loginErrorMessage(code)).toBeTruthy();
    }
    expect(isOidcErrorCode('nope')).toBe(false);
    expect(loginErrorMessage(null)).toBe('');
  });

  it('names the email in the no-account message and still tells them about the local link', () => {
    expect(loginErrorMessage('no_account', 'ana@example.com')).toContain('ana@example.com');
    expect(loginErrorMessage('no_account', 'ana@example.com')).toContain('no Bosun account');
    expect(loginErrorMessage('no_account')).toContain('no Bosun account');
  });

  it('tells the person to ask an administrator when the email is ambiguous', () => {
    expect(loginErrorMessage('ambiguous')).toMatch(/administrator/i);
  });
});
