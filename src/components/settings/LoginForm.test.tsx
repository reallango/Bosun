import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ refresh: async () => undefined }) }));

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import LoginForm, { type LoginFormProps } from './LoginForm';
import type { FC } from 'react';

const render = (props: LoginFormProps = {}) => renderToStaticMarkup(createElement(LoginForm as FC<LoginFormProps>, props));

describe('the login form with single sign-on', () => {
  it('shows only the password form when OIDC is off', () => {
    const html = render();
    expect(html).toContain('Sign In');
    expect(html).toContain('Username');
    expect(html).toContain('Password');
    expect(html).not.toContain('Sign in with');
    expect(html).not.toContain('Use a local account');
  });

  it('adds the provider button with the configured text and the local fallback link', () => {
    const html = render({ oidc: { display_name: 'Company login', only: false }, next: '/servers' });
    expect(html).toContain('Sign in with Company login');
    expect(html).toContain('href="/api/auth/oidc/start?next=%2Fservers"');
    expect(html).toContain('Use a local account');
    expect(html).toContain('href="/login?local=1"');
    expect(html).toContain('Sign In');
  });

  it('says the local account still works in OIDC-only mode', () => {
    const html = render({ oidc: { display_name: 'Single sign-on', only: true } });
    expect(html).toContain('A local account still works below.');
  });

  it('shows a server-side error message and keeps the local link', () => {
    const html = render({
      oidc: { display_name: 'Single sign-on', only: false },
      errorMessage: 'You signed in as ana@example.com, but there is no Bosun account for you.',
    });
    expect(html).toContain('no Bosun account');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Use a local account');
  });

  it('escapes provider-supplied text (never unescaped HTML)', () => {
    const html = render({ errorMessage: '<script>alert(1)</script>', oidc: { display_name: '<b>x</b>', only: false } });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});
