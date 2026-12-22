/**
 * Single sign-on (OIDC) settings. Admin only.
 *
 * GET  -> { enabled, display_name, issuer, client_id, client_secret_set, scopes, public_base_url,
 *           public_base_url_effective, redirect_uri, hint_header, only, test_ok_at, test_ok_email,
 *           test_ok_sub, test_matches_current, local_admin_ok, oidc_disable_env }
 * PUT  <- any of { enabled, display_name, issuer, client_id, client_secret, clear_client_secret,
 *                  scopes, public_base_url, hint_header, only }
 * The client secret is sealed with the master key and never returned.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, requireRole } from '@/lib/auth/middleware';
import { setConfig } from '@/lib/db/migrations';
import { encrypt } from '@/lib/crypto/keys';
import { getMasterKey } from '@/lib/secrets';
import { logAudit } from '@/lib/audit/logger';
import { fail, failFrom, ok } from '@/lib/api/response';
import { appBaseUrl } from '@/lib/mail';
import {
  checkDisplayName, checkHintHeader, checkPublicBaseUrl, normalizeIssuer, normalizeScopes,
} from '@/lib/auth/oidc/rules';
import {
  countLocalAdminsWithPassword, loadOidcSettings, oidcDisabledByEnv, testMatchesCurrent,
  type OidcSettings,
} from '@/lib/auth/oidc/settings';

export const dynamic = 'force-dynamic';

function bool(value: unknown): boolean {
  return value === true || value === 'true';
}

async function snapshot(settings: OidcSettings) {
  const effectiveBase = settings.public_base_url || (await appBaseUrl());
  return {
    enabled: settings.enabled,
    display_name: settings.display_name,
    issuer: settings.issuer,
    client_id: settings.client_id,
    client_secret_set: !!settings.client_secret_enc,
    scopes: settings.scopes,
    public_base_url: settings.public_base_url,
    public_base_url_effective: effectiveBase,
    redirect_uri: effectiveBase ? `${effectiveBase}/api/auth/oidc/callback` : null,
    hint_header: settings.hint_header,
    only: settings.only,
    test_ok_at: settings.test_ok_at,
    test_ok_email: settings.test_email,
    test_ok_sub: settings.test_sub,
    test_matches_current: testMatchesCurrent(settings),
    local_admin_ok: (await countLocalAdminsWithPassword()) > 0,
    oidc_disable_env: oidcDisabledByEnv(),
  };
}

export async function GET(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  try {
    return ok(await snapshot(await loadOidcSettings()));
  } catch (error) {
    return failFrom(error);
  }
}

export async function PUT(request: NextRequest) {
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const roleError = requireRole(auth, 'admin');
  if (roleError) return roleError;
  try {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return fail('Expected a JSON body', 400, 'INVALID_BODY');

    const current = await loadOidcSettings();
    const next: OidcSettings = { ...current };
    const updates: [string, string][] = [];
    const changed: string[] = [];
    const str = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

    if (body.display_name !== undefined) {
      const r = checkDisplayName(body.display_name);
      if (r.error) return fail(r.error, 400, 'VALIDATION');
      next.display_name = r.name;
      updates.push(['oidc.display_name', r.name]);
    }
    if (body.issuer !== undefined) {
      const raw = str(body.issuer);
      if (raw) {
        const r = normalizeIssuer(raw);
        if (r.error || !r.url) return fail(r.error || 'Invalid issuer URL', 400, 'VALIDATION');
        next.issuer = r.url;
      } else {
        next.issuer = '';
      }
      updates.push(['oidc.issuer', next.issuer]);
    }
    if (body.client_id !== undefined) {
      const clientId = str(body.client_id);
      if (clientId.length > 255) return fail('Client id is too long', 400, 'VALIDATION');
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(clientId)) return fail('Client id must not contain control characters', 400, 'VALIDATION');
      next.client_id = clientId;
      updates.push(['oidc.client_id', clientId]);
    }
    if (body.scopes !== undefined) {
      const r = normalizeScopes(body.scopes);
      if (r.error) return fail(r.error, 400, 'VALIDATION');
      next.scopes = r.scopes;
      updates.push(['oidc.scopes', r.scopes]);
    }
    if (body.public_base_url !== undefined) {
      const raw = str(body.public_base_url);
      if (raw) {
        const r = checkPublicBaseUrl(raw);
        if (r.error || !r.url) return fail(r.error || 'Invalid public base URL', 400, 'VALIDATION');
        next.public_base_url = r.url;
      } else {
        next.public_base_url = '';
      }
      updates.push(['oidc.public_base_url', next.public_base_url]);
    }
    if (body.hint_header !== undefined) {
      const r = checkHintHeader(body.hint_header);
      if (r.error) return fail(r.error, 400, 'VALIDATION');
      next.hint_header = r.header;
      updates.push(['oidc.hint_header', r.header]);
    }
    if (body.clear_client_secret === true) {
      next.client_secret_enc = '';
      updates.push(['oidc.client_secret_enc', '']);
      changed.push('client secret cleared');
    } else if (typeof body.client_secret === 'string' && body.client_secret !== '') {
      if (body.client_secret.length > 1024) return fail('Client secret is too long', 400, 'VALIDATION');
      next.client_secret_enc = encrypt(body.client_secret, getMasterKey());
      updates.push(['oidc.client_secret_enc', next.client_secret_enc]);
      changed.push('client secret set');
    }
    if (body.enabled !== undefined) {
      next.enabled = bool(body.enabled);
      updates.push(['oidc.enabled', next.enabled ? 'true' : 'false']);
    }

    if (next.enabled) {
      if (!next.issuer) return fail('An issuer URL is required to enable single sign-on', 400, 'VALIDATION');
      if (!next.client_id) return fail('A client id is required to enable single sign-on', 400, 'VALIDATION');
      if (!next.public_base_url && !(await appBaseUrl())) {
        return fail('Set the public base URL of Bosun (the exact address users open) so the redirect URI can be built', 400, 'VALIDATION');
      }
    }

    const identityChanged = next.issuer !== current.issuer || next.client_id !== current.client_id;
    if (identityChanged) {
      // A test sign-in only vouches for the issuer and client id it ran against.
      next.test_ok_at = null;
      next.test_issuer = null;
      next.test_client_id = null;
      next.test_email = null;
      next.test_sub = null;
      updates.push(['oidc.test_ok_at', ''], ['oidc.test_issuer', ''], ['oidc.test_client_id', ''], ['oidc.test_email', ''], ['oidc.test_sub', '']);
      if (next.only) {
        next.only = false;
        updates.push(['oidc.only', 'false']);
        changed.push('OIDC-only turned off (issuer or client id changed)');
      }
    }

    if (body.only !== undefined) {
      const only = bool(body.only);
      if (only) {
        if (!next.enabled) return fail('Turn single sign-on on before making it the only sign-in method', 400, 'VALIDATION');
        if (!testMatchesCurrent(next)) {
          return fail('Run a successful test sign-in for this issuer and client id before turning on OIDC-only mode', 400, 'VALIDATION');
        }
        if ((await countLocalAdminsWithPassword()) < 1) {
          return fail('OIDC-only mode needs at least one enabled local administrator with a password. Give a local admin a password first.', 400, 'VALIDATION');
        }
      }
      next.only = only;
      updates.push(['oidc.only', only ? 'true' : 'false']);
    } else if (!next.enabled && next.only) {
      next.only = false;
      updates.push(['oidc.only', 'false']);
      changed.push('OIDC-only turned off (single sign-on disabled)');
    }

    for (const [key, value] of updates) await setConfig(key, value);
    changed.push(...updates
      .filter(([key]) => !key.startsWith('oidc.test_') && key !== 'oidc.client_secret_enc')
      .map(([key, value]) => `${key}=${value}`));
    await logAudit({
      userId: auth.userId, action: 'config.update', category: 'config', status: 'success',
      details: `OIDC settings: ${changed.join(', ')}`.slice(0, 1000),
    });
    return ok(await snapshot(await loadOidcSettings()));
  } catch (error) {
    return failFrom(error);
  }
}
