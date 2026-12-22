/**
 * The single-use OIDC transaction cookie (`oidc_tx`): state, nonce, PKCE
 * verifier and the post-login destination, sealed and authenticated with a key
 * derived from AUTH_SECRET. AUTH_SECRET is shared by every node of a cluster,
 * so the callback can land on any node; the cookie is Lax (the provider returns
 * with a cross-site navigation) and scoped to /api/auth/oidc.
 */
import crypto from 'crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';
import { authSecret } from '@/lib/auth/jwt';

export const OIDC_TX_COOKIE = 'oidc_tx';
export const OIDC_TX_MAX_AGE = 600;
const PURPOSE = 'bosun-oidc-tx-v1';
const ALG = 'dir';
const ENC = 'A256GCM';

export interface OidcTransaction {
  state: string;
  nonce: string;
  code_verifier: string;
  next: string;
  test: boolean;
  created_at: number;
  /** The administrator who started a test sign-in (for the audit entry). */
  actor_id?: string;
}

function transactionKey(): Uint8Array {
  const derived = crypto.hkdfSync('sha256', Buffer.from(authSecret()), Buffer.alloc(0), Buffer.from(PURPOSE), 32);
  return new Uint8Array(derived);
}

export async function sealTransaction(tx: OidcTransaction): Promise<string> {
  return new EncryptJWT({ ...tx })
    .setProtectedHeader({ alg: ALG, enc: ENC })
    .setIssuedAt()
    .setExpirationTime(`${OIDC_TX_MAX_AGE}s`)
    .encrypt(transactionKey());
}

/** The transaction, or null when it is missing, tampered with or expired. */
export async function unsealTransaction(token: string | undefined | null): Promise<OidcTransaction | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtDecrypt(token, transactionKey(), {
      keyManagementAlgorithms: [ALG],
      contentEncryptionAlgorithms: [ENC],
    });
    if (typeof payload.state !== 'string' || typeof payload.nonce !== 'string'
      || typeof payload.code_verifier !== 'string' || typeof payload.next !== 'string') return null;
    return {
      state: payload.state,
      nonce: payload.nonce,
      code_verifier: payload.code_verifier,
      next: payload.next,
      test: payload.test === true,
      created_at: Number(payload.created_at) || 0,
      ...(typeof payload.actor_id === 'string' ? { actor_id: payload.actor_id } : {}),
    };
  } catch {
    return null;
  }
}

export function transactionCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.COOKIE_SECURE === 'true',
    sameSite: 'lax' as const,
    path: '/api/auth/oidc',
    maxAge: OIDC_TX_MAX_AGE,
  };
}

/** Clear the transaction cookie on the response (single use, success or failure). */
export function clearTransactionCookie(response: { cookies: { set: (name: string, value: string, options?: object) => void } }): void {
  response.cookies.set(OIDC_TX_COOKIE, '', { ...transactionCookieOptions(), maxAge: 0 });
}
