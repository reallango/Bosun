/**
 * Who did something: a signed-in user or an API key. Stored as JSON in `created_by` columns
 * (secrets, servers), so the same shape is used everywhere that records an author.
 */
import type { TokenPayload } from '@/lib/auth/jwt';

export interface PrincipalIdentity {
  type: 'user' | 'api_key';
  id: string;
  name: string;
}

/** The identity to record for the principal behind a request. */
export function principalInfo(principal: TokenPayload): PrincipalIdentity {
  const apiKey = principal.authType === 'api_key' || String(principal.userId).startsWith('apikey:');
  const id = String(principal.userId);
  return { type: apiKey ? 'api_key' : 'user', id, name: String(principal.username || id) };
}

/** Read a `created_by` JSON value back into an identity. Null for NULL or unreadable values. */
export function parsePrincipal(raw: unknown): PrincipalIdentity | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (typeof p.id !== 'string') return null;
    return { type: p.type === 'api_key' ? 'api_key' : 'user', id: p.id, name: typeof p.name === 'string' ? p.name : p.id };
  } catch {
    return null;
  }
}

/** Same type and id: the same actor, even if a display name changed. */
export function samePrincipal(a: PrincipalIdentity | null, b: PrincipalIdentity): boolean {
  return !!a && a.type === b.type && a.id === b.id;
}
