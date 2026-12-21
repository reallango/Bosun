import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OidcSettingsFields, OidcTestStatus, type OidcSettingsView } from './OidcSettingsCard';

const settings = (over: Partial<OidcSettingsView> = {}): OidcSettingsView => ({
  enabled: true,
  display_name: 'Company login',
  issuer: 'https://team.cloudflareaccess.com',
  client_id: 'client-1',
  client_secret_set: true,
  scopes: 'openid email profile',
  public_base_url: '',
  public_base_url_effective: 'https://bosun.example.com',
  redirect_uri: 'https://bosun.example.com/api/auth/oidc/callback',
  hint_header: 'Cf-Access-Jwt-Assertion',
  only: false,
  test_ok_at: null,
  test_ok_email: null,
  test_ok_sub: null,
  test_matches_current: false,
  local_admin_ok: true,
  oidc_disable_env: false,
  ...over,
});

const noop = () => undefined;
const renderFields = (s: OidcSettingsView) => renderToStaticMarkup(createElement(OidcSettingsFields, {
  s, set: noop, secret: '', setSecret: noop, saving: false, onSave: noop,
}));

describe('the single sign-on settings card', () => {
  it('shows every setting and the exact redirect URI to copy', () => {
    const html = renderFields(settings());
    expect(html).toContain('Single sign-on');
    expect(html).toContain('OIDC-only mode');
    expect(html).toContain('Button text');
    expect(html).toContain('Issuer URL');
    expect(html).toContain('Client id');
    expect(html).toContain('Client secret');
    expect(html).toContain('Scopes');
    expect(html).toContain('Public base URL');
    expect(html).toContain('Hint header');
    expect(html).toContain('https://bosun.example.com/api/auth/oidc/callback');
    expect(html).toContain('value="Cf-Access-Jwt-Assertion"');
    expect(html).toContain('•••••••• (saved, leave blank to keep)');
  });

  it('explains the OIDC-only prerequisites', () => {
    const html = renderFields(settings({ test_matches_current: false, local_admin_ok: false }));
    expect(html).toContain('Requires a successful test sign-in.');
    expect(html).toContain('Needs an enabled local admin with a password.');
  });

  it('warns when the recovery switch forces OIDC off', () => {
    const html = renderFields(settings({ oidc_disable_env: true }));
    expect(html).toContain('OIDC_DISABLE=1');
    expect(html).toContain('forced off');
  });

  it('shows the test-sign-in button and the recorded result', () => {
    const empty = renderToStaticMarkup(createElement(OidcTestStatus, { s: settings(), onTest: noop }));
    expect(empty).toContain('Test sign-in');
    expect(empty).toContain('No successful test sign-in recorded yet.');

    const ok = renderToStaticMarkup(createElement(OidcTestStatus, {
      s: settings({ test_ok_at: '2026-12-21T10:00:00.000Z', test_ok_email: 'ana@example.com', test_ok_sub: 'sub-1', test_matches_current: true }),
      onTest: noop,
    }));
    expect(ok).toContain('Last successful test');
    expect(ok).toContain('ana@example.com');
    expect(ok).toContain('sub-1');
  });

  it('tells the admin to re-run the test after an issuer or client id change', () => {
    const html = renderToStaticMarkup(createElement(OidcTestStatus, {
      s: settings({ test_ok_at: '2026-12-21T10:00:00.000Z', test_matches_current: false }), onTest: noop,
    }));
    expect(html).toContain('different issuer or client id');
  });
});
