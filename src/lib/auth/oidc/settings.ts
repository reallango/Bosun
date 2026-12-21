/**
 * OIDC settings, stored in app_config like the SMTP settings. The client
 * secret is sealed with the master key (`oidc.client_secret_enc`) and is never
 * returned by any API: callers get `client_secret_set` instead.
 */
import { rqlite, rowsToObjects } from '@/lib/db/rqlite-client';
import { getConfig } from '@/lib/db/migrations';
import { appBaseUrl } from '@/lib/mail';
import { DEFAULT_DISPLAY_NAME, DEFAULT_HINT_HEADER, DEFAULT_SCOPES } from './rules';

export const OIDC_KEYS = [
  'oidc.enabled',
  'oidc.display_name',
  'oidc.issuer',
  'oidc.client_id',
  'oidc.client_secret_enc',
  'oidc.scopes',
  'oidc.public_base_url',
  'oidc.hint_header',
  'oidc.only',
  'oidc.test_ok_at',
  'oidc.test_issuer',
  'oidc.test_client_id',
  'oidc.test_email',
  'oidc.test_sub',
] as const;

export interface OidcSettings {
  enabled: boolean;
  display_name: string;
  issuer: string;
  client_id: string;
  client_secret_enc: string;
  scopes: string;
  /** Configured base; empty means "derive from app.url / APP_URL". */
  public_base_url: string;
  hint_header: string;
  only: boolean;
  test_ok_at: string | null;
  test_issuer: string | null;
  test_client_id: string | null;
  test_email: string | null;
  test_sub: string | null;
}

/** The recovery switch: OIDC_DISABLE=1 forces OIDC off at startup. */
export function oidcDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.OIDC_DISABLE || '').toLowerCase();
  return value === '1' || value === 'true';
}

export async function readOidcValues(): Promise<Record<string, string | null>> {
  const r = await rqlite.query(
    `SELECT key, value FROM app_config WHERE key IN (${OIDC_KEYS.map(() => '?').join(', ')})`, [...OIDC_KEYS]);
  const out: Record<string, string | null> = {};
  for (const row of r.values || []) out[String(row[0])] = row[1] == null ? null : String(row[1]);
  return out;
}

export function settingsFromValues(v: Record<string, string | null>): OidcSettings {
  const s = (key: string) => (v[key] == null ? '' : String(v[key]));
  return {
    enabled: s('oidc.enabled') === 'true',
    display_name: s('oidc.display_name') || DEFAULT_DISPLAY_NAME,
    issuer: s('oidc.issuer'),
    client_id: s('oidc.client_id'),
    client_secret_enc: s('oidc.client_secret_enc'),
    scopes: s('oidc.scopes') || DEFAULT_SCOPES,
    public_base_url: s('oidc.public_base_url'),
    hint_header: v['oidc.hint_header'] == null ? DEFAULT_HINT_HEADER : s('oidc.hint_header'),
    only: s('oidc.only') === 'true',
    test_ok_at: s('oidc.test_ok_at') || null,
    test_issuer: s('oidc.test_issuer') || null,
    test_client_id: s('oidc.test_client_id') || null,
    test_email: s('oidc.test_email') || null,
    test_sub: s('oidc.test_sub') || null,
  };
}

export async function loadOidcSettings(): Promise<OidcSettings> {
  return settingsFromValues(await readOidcValues());
}

/** The base used for the redirect URI: configured, else app.url / APP_URL. Never the request Host. */
export async function oidcPublicBaseUrl(settings?: OidcSettings): Promise<string | null> {
  const s = settings ?? (await loadOidcSettings());
  if (s.public_base_url) return s.public_base_url;
  return appBaseUrl();
}

export async function oidcRedirectUri(settings?: OidcSettings): Promise<string | null> {
  const base = await oidcPublicBaseUrl(settings);
  return base ? `${base}/api/auth/oidc/callback` : null;
}

/** Configured and switched on, and not forced off by OIDC_DISABLE. */
export async function oidcAvailable(settings?: OidcSettings): Promise<boolean> {
  if (oidcDisabledByEnv()) return false;
  const s = settings ?? (await loadOidcSettings());
  return s.enabled && !!s.issuer && !!s.client_id;
}

/** The last successful test sign-in was for the current issuer and client id. */
export function testMatchesCurrent(s: OidcSettings): boolean {
  return !!s.test_ok_at && s.test_issuer === s.issuer && s.test_client_id === s.client_id;
}

export interface LocalAdminRow {
  id: string;
  username: string;
  role: string;
  disabled: boolean;
  password_hash: string;
}

/** A password someone could actually sign in with: a stored scrypt hash. */
export function hasUsablePassword(hash: string | null | undefined): boolean {
  return typeof hash === 'string' && /^scrypt:[0-9a-f]+:[0-9a-f]+$/i.test(hash);
}

export async function loadLocalAdminCandidates(): Promise<LocalAdminRow[]> {
  const r = await rqlite.query('SELECT id, username, role, disabled, password_hash FROM users');
  return rowsToObjects(r).map(row => ({
    id: String(row.id),
    username: String(row.username),
    role: String(row.role),
    disabled: Number(row.disabled) === 1,
    password_hash: String(row.password_hash || ''),
  }));
}

/** Enabled administrators who can still sign in with a local password (guide section 8). */
export async function countLocalAdminsWithPassword(): Promise<number> {
  const users = await loadLocalAdminCandidates();
  return users.filter(u => u.role === 'admin' && !u.disabled && hasUsablePassword(u.password_hash)).length;
}

/** Is OIDC-only mode on? Used by the last-local-admin guards. */
export async function oidcOnlyEnabled(): Promise<boolean> {
  if (oidcDisabledByEnv()) return false;
  return (await getConfig('oidc.only')) === 'true';
}
