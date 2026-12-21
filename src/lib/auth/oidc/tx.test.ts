import { afterEach, describe, expect, it, vi } from 'vitest';
import { OIDC_TX_COOKIE, sealTransaction, transactionCookieOptions, unsealTransaction } from './tx';

const tx = {
  state: 'state-1', nonce: 'nonce-1', code_verifier: 'verifier-1', next: '/servers', test: false, created_at: 123,
};

afterEach(() => {
  vi.useRealTimers();
  delete process.env.AUTH_SECRET;
  delete process.env.COOKIE_SECURE;
});

describe('the sealed OIDC transaction cookie', () => {
  it('round-trips the state, nonce, verifier, next path and test flag', async () => {
    const sealed = await sealTransaction(tx);
    expect(sealed.split('.')).toHaveLength(5);
    expect(await unsealTransaction(sealed)).toEqual(tx);
  });

  it('is single-use by the caller, and a missing or tampered cookie is refused', async () => {
    const sealed = await sealTransaction(tx);
    expect(await unsealTransaction(undefined)).toBeNull();
    expect(await unsealTransaction('')).toBeNull();
    expect(await unsealTransaction(`${sealed}x`)).toBeNull();
    const parts = sealed.split('.');
    const flipped = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}${parts[2].slice(-2) === 'AA' ? 'BB' : 'AA'}.${parts[3]}.${parts[4]}`;
    expect(await unsealTransaction(flipped)).toBeNull();
  });

  it('expires after ten minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const sealed = await sealTransaction(tx);
    vi.setSystemTime(new Date('2026-01-01T00:09:00Z'));
    expect(await unsealTransaction(sealed)).toEqual(tx);
    vi.setSystemTime(new Date('2026-01-01T00:10:01Z'));
    expect(await unsealTransaction(sealed)).toBeNull();
  });

  it('cannot be unsealed with another AUTH_SECRET (the key comes from the shared secret)', async () => {
    process.env.AUTH_SECRET = 'a'.repeat(48);
    const sealed = await sealTransaction(tx);
    process.env.AUTH_SECRET = 'b'.repeat(48);
    expect(await unsealTransaction(sealed)).toBeNull();
    process.env.AUTH_SECRET = 'a'.repeat(48);
    expect(await unsealTransaction(sealed)).toEqual(tx);
  });

  it('uses a Lax cookie scoped to the OIDC routes', () => {
    expect(OIDC_TX_COOKIE).toBe('oidc_tx');
    const options = transactionCookieOptions();
    expect(options.httpOnly).toBe(true);
    expect(options.sameSite).toBe('lax');
    expect(options.path).toBe('/api/auth/oidc');
    expect(options.maxAge).toBe(600);
    expect(options.secure).toBe(false);
    process.env.COOKIE_SECURE = 'true';
    expect(transactionCookieOptions().secure).toBe(true);
  });
});
