import { describe, expect, it } from 'vitest';
import {
  checkAbsoluteUrl, checkDisplayName, checkHintHeader, checkPublicBaseUrl, isValidHeaderName, normalizeIssuer,
  normalizeScopes, safeNextPath, timingSafeEqualString,
} from './rules';

describe('safeNextPath (no open redirects, R5)', () => {
  it('keeps ordinary relative paths', () => {
    for (const path of ['/', '/servers', '/servers/abc?tab=2', '/dashboards/x#y']) {
      expect(safeNextPath(path)).toBe(path);
    }
  });

  it('falls back to / for protocol-relative, absolute, backslash and control-character values', () => {
    for (const path of [
      '//evil.example', '///evil.example', 'https://evil.example', 'http://evil.example',
      '/\\evil.example', '\\\\evil.example', '/\tfoo', '/\u0000foo', '/\u007ffoo',
      '/javascript:alert(1)', '/http://evil.example', '', null, undefined, 42,
    ]) {
      expect(safeNextPath(path), String(path)).toBe('/');
    }
  });

  it('rejects very long values', () => {
    expect(safeNextPath(`/${'a'.repeat(3000)}`)).toBe('/');
  });
});

describe('issuer validation', () => {
  it('requires https, except for localhost', () => {
    expect(normalizeIssuer('https://login.example.com').error).toBeNull();
    expect(normalizeIssuer('http://localhost:8080').error).toBeNull();
    expect(normalizeIssuer('http://127.0.0.1:8080').error).toBeNull();
    expect(normalizeIssuer('http://login.example.com').error).toMatch(/https/);
  });

  it('allows http for tests only with OIDC_ALLOW_HTTP_ISSUER=1', () => {
    const env = { OIDC_ALLOW_HTTP_ISSUER: '1' } as unknown as NodeJS.ProcessEnv;
    expect(normalizeIssuer('http://provider.test:9000', env).error).toBeNull();
    expect(normalizeIssuer('http://provider.test:9000', {} as unknown as NodeJS.ProcessEnv).error).toMatch(/https/);
  });

  it('rejects malformed URLs, queries and fragments, and trims trailing slashes', () => {
    expect(normalizeIssuer('not a url').error).toMatch(/full URL/);
    expect(normalizeIssuer('https://login.example.com/?x=1').error).toMatch(/query/);
    expect(normalizeIssuer('https://login.example.com/#x').error).toMatch(/query/);
    expect(normalizeIssuer('https://user:pass@login.example.com').error).toMatch(/user name/);
    expect(normalizeIssuer('https://login.example.com///').url).toBe('https://login.example.com');
    expect(normalizeIssuer('').error).toMatch(/required/);
  });

  it('validates the public base URL the same way', () => {
    expect(checkPublicBaseUrl('https://bosun.example.com/').url).toBe('https://bosun.example.com');
    expect(checkPublicBaseUrl('http://bosun.example.com').error).toMatch(/https/);
    expect(checkPublicBaseUrl('http://localhost:3042').url).toBe('http://localhost:3042');
    expect(checkAbsoluteUrl('ftp://x.test', 'Thing').error).toMatch(/https/);
  });
});

describe('header and scope validation', () => {
  it('accepts RFC token header names and rejects the rest', () => {
    expect(isValidHeaderName('Cf-Access-Jwt-Assertion')).toBe(true);
    expect(isValidHeaderName('X-Forwarded-Auth')).toBe(true);
    expect(isValidHeaderName('x_forwarded')).toBe(true);
    expect(isValidHeaderName('bad header')).toBe(false);
    expect(isValidHeaderName('bad:header')).toBe(false);
    expect(isValidHeaderName('')).toBe(false);
    expect(isValidHeaderName('a'.repeat(101))).toBe(false);
  });

  it('treats an empty hint header as off and normalises whitespace', () => {
    expect(checkHintHeader('').header).toBe('');
    expect(checkHintHeader('   ').header).toBe('');
    expect(checkHintHeader(' X-Forwarded-Auth ').header).toBe('X-Forwarded-Auth');
    expect(checkHintHeader('bad header').error).toMatch(/header name/);
  });

  it('defaults scopes and requires openid', () => {
    expect(normalizeScopes('').scopes).toBe('openid email profile');
    expect(normalizeScopes('openid  email   profile').scopes).toBe('openid email profile');
    expect(normalizeScopes('openid openid').scopes).toBe('openid');
    expect(normalizeScopes('email profile').error).toMatch(/openid/);
    expect(normalizeScopes('openid bad\u0001scope').error).toMatch(/tokens/);
  });

  it('defaults and bounds the button text', () => {
    expect(checkDisplayName('').name).toBe('Single sign-on');
    expect(checkDisplayName('Company login').name).toBe('Company login');
    expect(checkDisplayName('x'.repeat(101)).error).toMatch(/100/);
    expect(checkDisplayName('a\u0000b').error).toMatch(/control/);
  });
});

describe('constant-time comparison', () => {
  it('matches only equal, non-empty strings', () => {
    expect(timingSafeEqualString('abc', 'abc')).toBe(true);
    expect(timingSafeEqualString('abc', 'abd')).toBe(false);
    expect(timingSafeEqualString('abc', 'abcd')).toBe(false);
    expect(timingSafeEqualString('', '')).toBe(false);
    expect(timingSafeEqualString(undefined, 'abc')).toBe(false);
  });
});
