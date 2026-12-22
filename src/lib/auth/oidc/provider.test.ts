import http from 'node:http';
import { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeProvider } from '../../../../test/fake-oidc-provider';
import {
  authorizationUrl, exchangeCode, getDiscovery, OidcError, pkceChallenge, resetProviderCache, verifyIdToken,
} from './provider';

let provider: FakeProvider;
const issuer = () => provider.issuer;
const clientId = 'bosun-test-client';

beforeEach(async () => {
  resetProviderCache();
  provider = await new FakeProvider({ clientId }).start();
});

afterEach(async () => {
  await provider.stop();
  resetProviderCache();
});

async function claimsFromProvider(): Promise<Record<string, unknown>> {
  return {
    iss: provider.issuer,
    aud: clientId,
    sub: provider.user.sub,
    email: provider.user.email,
    email_verified: provider.user.email_verified,
    nonce: 'nonce-1',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
  };
}

describe('ID token verification (guide 6.2 step 5, R2/R3)', () => {
  it('accepts a correctly signed token and caches discovery and keys', async () => {
    const token = await provider.sign(await claimsFromProvider());
    const identity = await verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' });
    expect(identity).toMatchObject({ sub: 'sub-1', email: 'ana@example.com', email_verified: true, iss: issuer() });

    await verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' });
    expect(provider.discoveryRequests).toBe(1);
    expect(provider.jwksRequests).toBe(1);
  });

  it('rejects a tampered signature', async () => {
    const token = await provider.sign(await claimsFromProvider());
    const [h, p, s] = token.split('.');
    const tampered = `${h}.${p}.${s.slice(0, -3)}${s.endsWith('AAA') ? 'BBB' : 'AAA'}`;
    await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: tampered, nonce: 'nonce-1' }))
      .rejects.toMatchObject({ code: 'signature' });
  });

  it('rejects a token signed with another key', async () => {
    const token = await provider.signWithForeignKey(await claimsFromProvider());
    await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' }))
      .rejects.toMatchObject({ code: 'signature' });
  });

  it('rejects alg none and HS256 signed with the public key', async () => {
    for (const token of [await provider.signNone(await claimsFromProvider()), await provider.signHs256WithPublicKey(await claimsFromProvider())]) {
      await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' }))
        .rejects.toMatchObject({ code: 'signature' });
    }
  });

  it('rejects the wrong issuer, audience and azp', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ iss: 'https://other.example' }, 'claims'],
      [{ aud: 'another-client' }, 'claims'],
      [{ aud: [clientId, 'another-client'], azp: 'another-client' }, 'claims'],
      [{ azp: 'another-client' }, 'claims'],
    ];
    for (const [override, code] of cases) {
      const token = await provider.sign({ ...(await claimsFromProvider()), ...override });
      await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' }), JSON.stringify(override))
        .rejects.toMatchObject({ code });
    }
  });

  it('accepts several audiences only with a matching azp', async () => {
    const token = await provider.sign({ ...(await claimsFromProvider()), aud: [clientId, 'another-client'], azp: clientId });
    await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' })).resolves.toMatchObject({ sub: 'sub-1' });
  });

  it('rejects an expired token, a missing expiry, a future nbf and a future iat', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const override of [{ exp: now - 120 }, { exp: undefined }, { nbf: now + 120 }, { iat: now + 120 }]) {
      const token = await provider.sign({ ...(await claimsFromProvider()), ...override });
      await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' }), JSON.stringify(override))
        .rejects.toMatchObject({ code: 'claims' });
    }
  });

  it('rejects a missing subject and a wrong nonce', async () => {
    const noSub = await provider.sign({ ...(await claimsFromProvider()), sub: undefined });
    await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: noSub, nonce: 'nonce-1' }))
      .rejects.toMatchObject({ code: 'claims' });
    const token = await provider.sign(await claimsFromProvider());
    await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'other' }))
      .rejects.toMatchObject({ code: 'claims' });
  });

  it('refreshes the key set once for an unknown kid, then succeeds', async () => {
    const newKid = await provider.rotate('RS256');
    provider.jwksKidsForRequest = n => (n === 1 ? ['rsa-1'] : [newKid]);
    const token = await provider.sign(await claimsFromProvider());
    await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' })).resolves.toMatchObject({ sub: 'sub-1' });
    expect(provider.jwksRequests).toBe(2);
  });

  it('does not hammer the provider with a flood of unknown kids', async () => {
    provider.jwksKidsForRequest = () => ['rsa-1'];
    const claims = await claimsFromProvider();
    for (let i = 0; i < 5; i++) {
      const token = await provider.sign(claims, { kid: 'ghost' });
      await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' }))
        .rejects.toMatchObject({ code: 'signature' });
    }
    expect(provider.jwksRequests).toBe(2);
  });

  it('supports ES256', async () => {
    const kid = await provider.rotate('ES256');
    provider.jwksKidsForRequest = () => [kid];
    const token = await provider.sign(await claimsFromProvider());
    await expect(verifyIdToken({ issuer: issuer(), clientId, idToken: token, nonce: 'nonce-1' })).resolves.toMatchObject({ sub: 'sub-1' });
  });
});

describe('discovery and fetch safety', () => {
  it('rejects a discovery document for another issuer', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        issuer: 'https://other.example',
        authorization_endpoint: 'https://other.example/authorize',
        token_endpoint: 'https://other.example/token',
        jwks_uri: 'https://other.example/jwks',
      }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(getDiscovery(`http://127.0.0.1:${port}`)).rejects.toMatchObject({ code: 'claims' });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('does not follow a redirect from the discovery endpoint', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { location: 'https://evil.example/openid-configuration' });
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(getDiscovery(`http://127.0.0.1:${port}`)).rejects.toMatchObject({ code: 'provider' });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('refuses an oversized discovery document', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(600 * 1024));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(getDiscovery(`http://127.0.0.1:${port}`)).rejects.toMatchObject({ code: 'provider' });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('reports an unreachable provider as a provider error', async () => {
    await expect(getDiscovery('http://127.0.0.1:1')).rejects.toMatchObject({ code: 'provider' });
  });
});

describe('the code exchange', () => {
  async function startFlow(verifier = 'v'.repeat(43)) {
    const discovery = await getDiscovery(issuer());
    const url = authorizationUrl({
      discovery, clientId, redirectUri: 'http://bosun.test/api/auth/oidc/callback', scopes: 'openid email profile',
      state: 'state-1', nonce: 'nonce-1', codeChallenge: pkceChallenge(verifier),
    });
    const { code } = await provider.authorize(url);
    return { discovery, code, verifier };
  }

  it('redeems the code and returns the ID token', async () => {
    const { discovery, code, verifier } = await startFlow();
    const idToken = await exchangeCode({
      discovery, clientId, clientSecret: provider.clientSecret, code,
      redirectUri: 'http://bosun.test/api/auth/oidc/callback', codeVerifier: verifier,
    });
    expect(idToken.split('.')).toHaveLength(3);
    expect(provider.tokenRequests).toBe(1);
  });

  it('fails when the PKCE verifier does not match', async () => {
    const { discovery, code } = await startFlow();
    await expect(exchangeCode({
      discovery, clientId, clientSecret: provider.clientSecret, code,
      redirectUri: 'http://bosun.test/api/auth/oidc/callback', codeVerifier: 'w'.repeat(43),
    })).rejects.toBeInstanceOf(OidcError);
  });

  it('fails cleanly when the token endpoint errors', async () => {
    const { discovery, code, verifier } = await startFlow();
    provider.tokenStatus = 500;
    await expect(exchangeCode({
      discovery, clientId, clientSecret: provider.clientSecret, code,
      redirectUri: 'http://bosun.test/api/auth/oidc/callback', codeVerifier: verifier,
    })).rejects.toMatchObject({ code: 'exchange' });
  });

  it('builds an authorization URL with PKCE, state and nonce', async () => {
    const discovery = await getDiscovery(issuer());
    const url = new URL(authorizationUrl({
      discovery, clientId, redirectUri: 'https://bosun.example.com/api/auth/oidc/callback',
      scopes: 'openid email', state: 's', nonce: 'n', codeChallenge: 'c',
    }));
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe('s');
    expect(url.searchParams.get('nonce')).toBe('n');
    expect(url.searchParams.get('redirect_uri')).toBe('https://bosun.example.com/api/auth/oidc/callback');
  });
});
