import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeDb } from '../../../../test/fake-db';

const state = vi.hoisted(() => ({ db: null as FakeDb | null }));

vi.mock('@/lib/db/rqlite-client', async () => {
  const { FakeDb, rowsToObjects } = await import('../../../../test/fake-db');
  state.db = new FakeDb();
  return { rqlite: state.db, rowsToObjects };
});

import {
  countLocalAdminsWithPassword, hasUsablePassword, loadOidcSettings, oidcAvailable, oidcDisabledByEnv,
  oidcPublicBaseUrl, oidcRedirectUri, settingsFromValues, testMatchesCurrent,
} from './settings';

const db = () => state.db!;

beforeEach(() => {
  db().reset();
  delete process.env.OIDC_DISABLE;
  delete process.env.APP_URL;
});

describe('settings defaults', () => {
  it('uses the documented defaults for an empty configuration', () => {
    const s = settingsFromValues({});
    expect(s).toMatchObject({
      enabled: false, display_name: 'Single sign-on', issuer: '', client_id: '', client_secret_enc: '',
      scopes: 'openid email profile', public_base_url: '', hint_header: 'Cf-Access-Jwt-Assertion', only: false,
    });
  });

  it('keeps an empty hint header as empty (no hint behaviour)', () => {
    expect(settingsFromValues({ 'oidc.hint_header': '' }).hint_header).toBe('');
  });

  it('reads and writes through app_config', async () => {
    db().config.set('oidc.enabled', 'true');
    db().config.set('oidc.issuer', 'https://idp.example');
    db().config.set('oidc.client_id', 'client-1');
    const s = await loadOidcSettings();
    expect(s).toMatchObject({ enabled: true, issuer: 'https://idp.example', client_id: 'client-1' });
    expect(await oidcAvailable(s)).toBe(true);
  });
});

describe('OIDC_DISABLE (the recovery switch)', () => {
  it('recognises 1 and true', () => {
    expect(oidcDisabledByEnv({ OIDC_DISABLE: '1' } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(oidcDisabledByEnv({ OIDC_DISABLE: 'true' } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(oidcDisabledByEnv({ OIDC_DISABLE: '0' } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(oidcDisabledByEnv({} as unknown as NodeJS.ProcessEnv)).toBe(false);
  });

  it('makes OIDC unavailable even when the settings are enabled', async () => {
    process.env.OIDC_DISABLE = '1';
    db().config.set('oidc.enabled', 'true');
    db().config.set('oidc.issuer', 'https://idp.example');
    db().config.set('oidc.client_id', 'client-1');
    expect(await oidcAvailable()).toBe(false);
  });

  it('needs an issuer and client id as well as the switch', async () => {
    db().config.set('oidc.enabled', 'true');
    expect(await oidcAvailable()).toBe(false);
    db().config.set('oidc.issuer', 'https://idp.example');
    expect(await oidcAvailable()).toBe(false);
    db().config.set('oidc.client_id', 'client-1');
    expect(await oidcAvailable()).toBe(true);
  });
});

describe('the redirect URI base', () => {
  it('comes from the configured public base URL first, then app.url / APP_URL', async () => {
    db().config.set('oidc.public_base_url', 'https://sso.example.com');
    expect(await oidcPublicBaseUrl()).toBe('https://sso.example.com');
    expect(await oidcRedirectUri()).toBe('https://sso.example.com/api/auth/oidc/callback');

    db().config.delete('oidc.public_base_url');
    db().config.set('app.url', 'https://bosun.example.com/');
    expect(await oidcPublicBaseUrl()).toBe('https://bosun.example.com');
    expect(await oidcRedirectUri()).toBe('https://bosun.example.com/api/auth/oidc/callback');
  });

  it('falls back to APP_URL and returns null when nothing is configured', async () => {
    expect(await oidcPublicBaseUrl()).toBeNull();
    expect(await oidcRedirectUri()).toBeNull();
    process.env.APP_URL = 'https://from-env.example.com';
    expect(await oidcPublicBaseUrl()).toBe('https://from-env.example.com');
  });
});

describe('test-sign-in gating and local admins', () => {
  it('only trusts a test recorded for the current issuer and client id', () => {
    const base = settingsFromValues({ 'oidc.issuer': 'https://a', 'oidc.client_id': 'c1', 'oidc.test_ok_at': '2026-01-01' });
    expect(testMatchesCurrent({ ...base, test_issuer: 'https://a', test_client_id: 'c1' })).toBe(true);
    expect(testMatchesCurrent({ ...base, test_issuer: 'https://b', test_client_id: 'c1' })).toBe(false);
    expect(testMatchesCurrent({ ...base, test_issuer: 'https://a', test_client_id: 'c2' })).toBe(false);
    expect(testMatchesCurrent({ ...base, test_ok_at: null, test_issuer: 'https://a', test_client_id: 'c1' })).toBe(false);
  });

  it('counts only enabled admins whose stored password is usable', async () => {
    expect(hasUsablePassword('scrypt:aa:bb')).toBe(true);
    expect(hasUsablePassword('scrypt:nothex:zz')).toBe(false);
    expect(hasUsablePassword('')).toBe(false);
    expect(hasUsablePassword('!unusable')).toBe(false);
    db().users.push(
      { id: 'a1', username: 'a1', role: 'admin', email: null, disabled: 0, password_hash: 'scrypt:aa:bb' },
      { id: 'a2', username: 'a2', role: 'admin', email: null, disabled: 1, password_hash: 'scrypt:aa:bb' },
      { id: 'a3', username: 'a3', role: 'admin', email: null, disabled: 0, password_hash: '!unusable' },
      { id: 'o1', username: 'o1', role: 'operator', email: null, disabled: 0, password_hash: 'scrypt:aa:bb' },
    );
    expect(await countLocalAdminsWithPassword()).toBe(1);
  });
});
