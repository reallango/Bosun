/**
 * GET /api/auth/methods (public): what the login page may offer.
 * `{ data: { local: true, oidc: { enabled, display_name, only } | null } }`.
 * No secrets, no issuer, no client id.
 */
import { NextResponse } from 'next/server';
import { loadOidcSettings, oidcAvailable } from '@/lib/auth/oidc/settings';

export const dynamic = 'force-dynamic';

export async function GET() {
  let oidc: { enabled: boolean; display_name: string; only: boolean } | null = null;
  try {
    const settings = await loadOidcSettings();
    if (await oidcAvailable(settings)) {
      oidc = { enabled: true, display_name: settings.display_name, only: settings.only };
    }
  } catch {
    oidc = null;
  }
  return NextResponse.json(
    { data: { local: true, oidc } },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
