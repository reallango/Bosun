import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import LoginForm from '@/components/settings/LoginForm';
import { AuthBrand } from '@/components/settings/AuthBrand';
import { isSetupRequired } from '@/lib/auth/setup-state';
import { loadOidcSettings, oidcAvailable } from '@/lib/auth/oidc/settings';
import {
  acceptsHtml, hintHeaderPresent, isOidcErrorCode, loginErrorMessage, loginPageDecision, OIDC_EMAIL_COOKIE,
} from '@/lib/auth/oidc/login-page';
import { safeNextPath } from '@/lib/auth/oidc/rules';

export const dynamic = 'force-dynamic';

type SearchParams = { [key: string]: string | string[] | undefined };

function one(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export default async function LoginPage(props: { searchParams?: Promise<SearchParams> }) {
  const searchParams = await props.searchParams;
  if (await isSetupRequired()) redirect('/setup');

  const params = searchParams || {};
  const requestHeaders = await headers();
  const requestCookies = await cookies();

  const rawError = one(params.error);
  const errorCode = isOidcErrorCode(rawError) ? rawError : null;
  const localRequested = one(params.local) !== null;
  const next = safeNextPath(one(params.next) || '/');
  const signedIn = !!requestCookies.get('access_token')?.value;

  let oidcEnabled = false;
  let oidcOnly = false;
  let displayName = 'Single sign-on';
  let hintPresent = false;
  try {
    const settings = await loadOidcSettings();
    oidcEnabled = await oidcAvailable(settings);
    oidcOnly = oidcEnabled && settings.only;
    displayName = settings.display_name;
    // Only the presence of a non-empty header matters; its value is never read (R1).
    hintPresent = oidcEnabled && hintHeaderPresent(name => requestHeaders.get(name), settings.hint_header);
  } catch {
    oidcEnabled = false;
  }

  const decision = loginPageDecision({
    oidcEnabled,
    oidcOnly,
    hintHeaderPresent: hintPresent,
    localRequested,
    errorPresent: !!rawError,
    failedCookiePresent: !!requestCookies.get('oidc_failed')?.value,
    signedIn,
    next,
    acceptsHtml: acceptsHtml(requestHeaders.get('accept')),
  });
  if (decision.kind === 'redirect') {
    redirect(`/api/auth/oidc/start?next=${encodeURIComponent(decision.next)}`);
  }

  const email = requestCookies.get(OIDC_EMAIL_COOKIE)?.value || null;
  const errorMessage = loginErrorMessage(errorCode, email);

  return (
    <>
      <AuthBrand subtitle="Multi-Server Management Dashboard" />
      <LoginForm
        oidc={oidcEnabled ? { display_name: displayName, only: oidcOnly } : null}
        errorMessage={errorMessage || undefined}
        next={next}
      />
    </>
  );
}
