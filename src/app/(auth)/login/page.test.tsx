import { beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  headers: {} as Record<string, string>,
  cookies: {} as Record<string, string>,
  settings: null as Record<string, unknown> | null,
  enabled: true,
  redirects: [] as string[],
}));

vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    env.redirects.push(path);
    const error = new Error('NEXT_REDIRECT') as Error & { path: string };
    error.path = path;
    throw error;
  },
}));

vi.mock('next/headers', () => ({
  headers: () => ({ get: (name: string) => env.headers[name.toLowerCase()] ?? null }),
  cookies: () => ({ get: (name: string) => (name in env.cookies ? { value: env.cookies[name] } : undefined) }),
}));

vi.mock('@/lib/auth/setup-state', () => ({ isSetupRequired: async () => false }));
vi.mock('@/lib/auth/oidc/settings', () => ({
  loadOidcSettings: async () => env.settings,
  oidcAvailable: async () => env.enabled,
}));
vi.mock('@/components/settings/LoginForm', async () => {
  const React = await import('react');
  return {
    default: (props: { oidc?: unknown; errorMessage?: string; next?: string }) => React.createElement('div', {
      'data-testid': 'login-form',
      'data-oidc': JSON.stringify(props.oidc ?? null),
      'data-error': props.errorMessage || '',
      'data-next': props.next || '',
    }),
  };
});

import { renderToStaticMarkup } from 'react-dom/server';
import LoginPage from './page';

const settings = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  display_name: 'Company login',
  issuer: 'https://idp.example.com',
  client_id: 'client-1',
  client_secret_enc: '',
  scopes: 'openid email profile',
  public_base_url: 'https://bosun.example.com',
  hint_header: 'Cf-Access-Jwt-Assertion',
  only: false,
  test_ok_at: null,
  test_issuer: null,
  test_client_id: null,
  test_email: null,
  test_sub: null,
  ...over,
});

async function load(params: Record<string, string | string[]> = {}): Promise<{ redirect?: string; html?: string }> {
  try {
    const element = await LoginPage({ searchParams: Promise.resolve(params) });
    return { html: renderToStaticMarkup(element) };
  } catch (error) {
    if (error instanceof Error && error.message === 'NEXT_REDIRECT') return { redirect: (error as Error & { path: string }).path };
    throw error;
  }
}

beforeEach(() => {
  env.headers = { accept: 'text/html' };
  env.cookies = {};
  env.settings = settings();
  env.enabled = true;
  env.redirects = [];
});

describe('the login page server decision', () => {
  it('shows the form with the provider button when there is no hint and not OIDC-only', async () => {
    const { html } = await load({ next: '/servers' });
    expect(html).toContain('data-testid="login-form"');
    expect(html).toContain('&quot;display_name&quot;:&quot;Company login&quot;');
    expect(html).toContain('data-next="/servers"');
  });

  it('redirects to the start route when the hint header is present, carrying next', async () => {
    env.headers['cf-access-jwt-assertion'] = 'anything';
    expect(await load({ next: '/servers' })).toEqual({ redirect: '/api/auth/oidc/start?next=%2Fservers' });
  });

  it('ignores the value of the hint header (presence only, R1)', async () => {
    for (const value of ['not-a-jwt', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJhZG1pbiJ9.', 'admin@example.com']) {
      env.headers['cf-access-jwt-assertion'] = value;
      expect((await load()).redirect).toBe('/api/auth/oidc/start?next=%2F');
    }
    env.headers['cf-access-jwt-assertion'] = '   ';
    expect((await load()).html).toContain('login-form');
  });

  it('uses a differently configured header name and turns the hint off when empty', async () => {
    env.settings = settings({ hint_header: 'X-Forwarded-Auth' });
    env.headers['cf-access-jwt-assertion'] = 'anything';
    expect((await load()).html).toContain('login-form');
    env.headers['x-forwarded-auth'] = 'anything';
    expect((await load()).redirect).toBe('/api/auth/oidc/start?next=%2F');

    env.headers = { accept: 'text/html', 'cf-access-jwt-assertion': 'anything' };
    env.settings = settings({ hint_header: '' });
    expect((await load()).html).toContain('login-form');
  });

  it('redirects everyone in OIDC-only mode', async () => {
    env.settings = settings({ only: true });
    expect((await load()).redirect).toBe('/api/auth/oidc/start?next=%2F');
  });

  it('never redirects for ?local=1, ?error=, the oidc_failed cookie or a signed-in user', async () => {
    env.settings = settings({ only: true });
    env.headers['cf-access-jwt-assertion'] = 'anything';
    expect((await load({ local: '1' })).html).toContain('login-form');
    expect((await load({ error: 'no_account' })).html).toContain('login-form');
    env.cookies.oidc_failed = '1';
    expect((await load()).html).toContain('login-form');
    env.cookies = { access_token: 'session' };
    expect((await load()).html).toContain('login-form');
  });

  it('shows the message for each error code and the email for no_account', async () => {
    env.cookies.oidc_last_email = 'ana@example.com';
    const { html } = await load({ error: 'no_account' });
    expect(html).toContain('no Bosun account');
    expect(html).toContain('ana@example.com');
    expect((await load({ error: 'ambiguous' })).html).toContain('administrator');
    expect((await load({ error: 'signature' })).html).toContain('could not be verified');
  });

  it('validates next before handing it to the start route', async () => {
    env.settings = settings({ only: true });
    expect((await load({ next: '//evil.example' })).redirect).toBe('/api/auth/oidc/start?next=%2F');
    expect((await load({ next: 'https://evil.example' })).redirect).toBe('/api/auth/oidc/start?next=%2F');
  });

  it('does not redirect or offer OIDC when it is off or OIDC_DISABLE is set', async () => {
    env.enabled = false;
    env.headers['cf-access-jwt-assertion'] = 'anything';
    const { html } = await load();
    expect(html).toContain('data-oidc="null"');
  });

  it('never redirects an API/XHR call that asks for JSON or sends a fetch default', async () => {
    env.settings = settings({ only: true });
    env.headers.accept = 'application/json';
    expect((await load()).html).toContain('login-form');
    env.headers.accept = '*/*';
    expect((await load()).html).toContain('login-form');
    env.headers['cf-access-jwt-assertion'] = 'anything';
    expect((await load()).html).toContain('login-form');
  });
});
