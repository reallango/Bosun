/**
 * An in-process fake OpenID Connect provider for tests: discovery, JWKS,
 * authorization and token endpoints over a real local HTTP server. Keys are
 * made with jose; tokens are signed for real.
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';

export interface FakeProviderUser {
  sub: string;
  email: string | null;
  email_verified: boolean;
  name?: string | null;
}

interface IssuedCode {
  code: string;
  nonce: string;
  redirectUri: string;
  challenge: string;
  claims: Record<string, unknown>;
}

interface SigningKey {
  kid: string;
  alg: 'RS256' | 'ES256';
  privateKey: CryptoKey;
  publicJwk: JWK;
}

export interface FakeProviderOptions {
  clientId?: string;
  clientSecret?: string;
}

export class FakeProvider {
  readonly clientId: string;
  readonly clientSecret: string;
  issuer = '';
  user: FakeProviderUser = { sub: 'sub-1', email: 'ana@example.com', email_verified: true, name: 'Ana' };
  discoveryRequests = 0;
  jwksRequests = 0;
  tokenRequests = 0;
  /** Token endpoint answers this status instead of a token when set. */
  tokenStatus: number | null = null;
  /** Replace the ID token the token endpoint returns (negative tests). */
  idTokenOverride: ((claims: Record<string, unknown>) => Promise<string>) | null = null;
  /** Which kids the JWKS endpoint advertises, by request number (1-based). */
  jwksKidsForRequest: ((n: number) => string[]) | null = null;
  /** Override ID token claims per authorization (aud, iss, exp, nonce, ...). */
  claimsOverride: Record<string, unknown> = {};

  private server: http.Server | null = null;
  private keys = new Map<string, SigningKey>();
  private activeKid = '';
  private codes = new Map<string, IssuedCode>();

  constructor(options: FakeProviderOptions = {}) {
    this.clientId = options.clientId || 'bosun-test-client';
    this.clientSecret = options.clientSecret || 'test-secret';
  }

  async start(): Promise<this> {
    await this.addKey('rsa-1', 'RS256');
    this.activeKid = 'rsa-1';
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    const port = (this.server!.address() as AddressInfo).port;
    this.issuer = `http://127.0.0.1:${port}`;
    return this;
  }

  async stop(): Promise<void> {
    if (this.server) await new Promise<void>(resolve => this.server!.close(() => resolve()));
    this.server = null;
  }

  private async addKey(kid: string, alg: 'RS256' | 'ES256'): Promise<SigningKey> {
    const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
    const publicJwk = { ...(await exportJWK(publicKey)), kid, alg, use: 'sig' };
    const key: SigningKey = { kid, alg, privateKey, publicJwk };
    this.keys.set(kid, key);
    return key;
  }

  /** Add a fresh signing key and make it the one new tokens use. */
  async rotate(alg: 'RS256' | 'ES256' = 'RS256'): Promise<string> {
    const kid = `${alg.toLowerCase()}-${this.keys.size + 1}`;
    await this.addKey(kid, alg);
    this.activeKid = kid;
    return kid;
  }

  activeKey(): SigningKey {
    return this.keys.get(this.activeKid)!;
  }

  /** Sign arbitrary claims with the active key (or a named one). */
  async sign(claims: Record<string, unknown>, options: { kid?: string; alg?: 'RS256' | 'ES256' } = {}): Promise<string> {
    // A kid that is not in the key set still signs with the active key: the header then names a key the JWKS
    // endpoint does not advertise (the unknown-kid path).
    const key = this.keys.get(options.kid || this.activeKid) || this.activeKey();
    return new SignJWT(claims)
      .setProtectedHeader({ alg: options.alg || key.alg, kid: options.kid || key.kid, typ: 'JWT' })
      .sign(key.privateKey);
  }

  /** Sign with a key the JWKS endpoint never advertises (tampered/foreign token). */
  async signWithForeignKey(claims: Record<string, unknown>): Promise<string> {
    const { privateKey } = await generateKeyPair('RS256');
    return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'foreign', typ: 'JWT' }).sign(privateKey);
  }

  /** Sign HS256 with the RSA public key (algorithm confusion). */
  async signHs256WithPublicKey(claims: Record<string, unknown>): Promise<string> {
    const jwk = this.activeKey().publicJwk;
    const secret = new TextEncoder().encode(JSON.stringify(jwk));
    return new SignJWT(claims).setProtectedHeader({ alg: 'HS256', kid: this.activeKey().kid, typ: 'JWT' }).sign(secret);
  }

  async signNone(claims: Record<string, unknown>): Promise<string> {
    const header = Buffer.from(JSON.stringify({ alg: 'none', kid: this.activeKid, typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${header}.${body}.`;
  }

  /** Run the authorization endpoint like a browser would, and return code + state from the redirect. */
  async authorize(startUrl: string): Promise<{ code: string; state: string; location: string }> {
    const url = new URL(startUrl);
    const response = await fetch(`${this.issuer}/authorize?${url.searchParams.toString()}`, { redirect: 'manual' });
    const location = response.headers.get('location');
    if (!location) throw new Error(`authorize answered ${response.status} without a Location`);
    const back = new URL(location);
    return {
      code: back.searchParams.get('code') || '',
      state: back.searchParams.get('state') || '',
      location,
    };
  }

  private baseClaims(): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: this.issuer,
      aud: this.clientId,
      sub: this.user.sub,
      email: this.user.email,
      email_verified: this.user.email_verified,
      name: this.user.name,
      iat: now,
      exp: now + 300,
    };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', this.issuer || 'http://127.0.0.1');
    if (url.pathname === '/.well-known/openid-configuration') {
      this.discoveryRequests += 1;
      this.json(res, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        jwks_uri: `${this.issuer}/jwks`,
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        id_token_signing_alg_values_supported: ['RS256', 'ES256'],
      });
      return;
    }
    if (url.pathname === '/jwks') {
      this.jwksRequests += 1;
      const kids = this.jwksKidsForRequest ? this.jwksKidsForRequest(this.jwksRequests) : [this.activeKid];
      const keys = kids.map(kid => this.keys.get(kid)?.publicJwk).filter(Boolean);
      this.json(res, { keys });
      return;
    }
    if (url.pathname === '/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri') || '';
      const state = url.searchParams.get('state') || '';
      const nonce = url.searchParams.get('nonce') || '';
      const challenge = url.searchParams.get('code_challenge') || '';
      const code = `code-${Math.random().toString(36).slice(2)}`;
      const claims = { ...this.baseClaims(), nonce, ...this.claimsOverride };
      this.codes.set(code, { code, nonce, redirectUri, challenge, claims });
      const back = new URL(redirectUri);
      back.searchParams.set('code', code);
      back.searchParams.set('state', state);
      res.writeHead(302, { location: back.toString() });
      res.end();
      return;
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      this.tokenRequests += 1;
      const body = await readBody(req);
      const params = new URLSearchParams(body);
      const auth = req.headers.authorization || '';
      let basicOk = true;
      if (auth.startsWith('Basic ')) {
        const [id, secret] = Buffer.from(auth.slice(6), 'base64').toString().split(':');
        basicOk = decodeURIComponent(id) === this.clientId && decodeURIComponent(secret) === this.clientSecret;
      }
      const issued = this.codes.get(params.get('code') || '');
      if (this.tokenStatus) {
        this.json(res, { error: 'server_error' }, this.tokenStatus);
        return;
      }
      if (!issued || !basicOk || params.get('grant_type') !== 'authorization_code') {
        this.json(res, { error: 'invalid_grant' }, 400);
        return;
      }
      if (params.get('redirect_uri') !== issued.redirectUri) {
        this.json(res, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, 400);
        return;
      }
      const { createHash } = await import('node:crypto');
      const challenge = createHash('sha256').update(params.get('code_verifier') || '').digest('base64url');
      if (challenge !== issued.challenge) {
        this.json(res, { error: 'invalid_grant', error_description: 'PKCE mismatch' }, 400);
        return;
      }
      this.codes.delete(issued.code);
      const idToken = this.idTokenOverride ? await this.idTokenOverride(issued.claims) : await this.sign(issued.claims);
      this.json(res, { access_token: 'provider-access-token', token_type: 'Bearer', id_token: idToken });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  }

  private json(res: http.ServerResponse, body: unknown, status = 200): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}
