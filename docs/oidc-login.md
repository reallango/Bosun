# Single sign-on (OIDC)

Bosun can sign people in with an OpenID Connect provider such as Cloudflare Access,
Keycloak, Authentik, Entra ID or Google. The provider says **who** signed in; Bosun
still decides **what they may do**. Roles and permission groups stay exactly as they
are in Settings → Users and Permission groups.

This page is the administrator guide. The design and security rules are in
[oidc-login-implementation-guide.md](oidc-login-implementation-guide.md); the
reference implementation is listed in its appendix.

## What it does and does not do

- **It does not create accounts.** A person must already have a Bosun account. The
  first OIDC sign-in links the provider identity to that account by its verified
  email address; after that the link is locked to the provider's issuer and subject.
- **It does not take roles from the provider.** No `groups` scope is requested.
- **It skips Bosun's own two-step verification for OIDC sign-ins**, because the
  provider already authenticated the person.
- **It never trusts the hint header as identity.** The header only decides whether
  the login page forwards to the provider. See [The hint header](#the-hint-header).
- **It keeps a local way in.** Password login stays available at `/login?local=1`,
  including in OIDC-only mode.

## Cloudflare Access (SaaS OIDC application)

Cloudflare Access uses two different Access applications:

1. a **self-hosted** application in front of Bosun, which adds
   `Cf-Access-Jwt-Assertion` to requests that passed Access (this is the hint), and
2. a **SaaS OIDC** application, which is the OpenID Connect provider Bosun talks to.

Create the SaaS application:

1. Cloudflare dashboard → **Zero Trust** → **Access** → **Applications**.
2. **Add an application** → **SaaS**.
3. Choose **OpenID Connect** as the SaaS provider.
4. Fill in:
   - **Application name**: `Bosun` (anything).
   - **Redirect URL**: `https://bosun.example.com/api/auth/oidc/callback` — the exact
     address people use, with no trailing slash. Bosun also shows this value in the
     settings card so you can copy it.
5. Save. Copy the **Client ID**, **Client secret** and the **issuer** (for example
   `https://your-team.cloudflareaccess.com`).
6. Add an Access policy that allows the people who may sign in. This is the first
   gate; Bosun's account mapping is the second.

If Bosun itself is also behind a self-hosted Access application, the browser gets a
Cloudflare session first and the OIDC redirect usually completes silently. That is
what makes the sign-in feel automatic.

Make sure the provider returns `email` and `email_verified: true` in the ID token.
Cloudflare Access includes both; some providers need the `email` scope. Without a
verified email the first sign-in is refused with `email_unverified` (see
[Troubleshooting](#troubleshooting)), because this version has no manual link
screen: a verified email is the only first-time link.

## Generic provider notes

Register Bosun as a **confidential web application** using the authorization-code
flow:

- Redirect URI: `https://<your-bosun>/api/auth/oidc/callback` (exact match).
- Grant: authorization code, PKCE `S256` if the provider offers it.
- Scopes: `openid email profile`. Do not request `groups`.
- Copy the issuer URL, client id and client secret into Bosun.

Bosun reads every endpoint from `<issuer>/.well-known/openid-configuration`; there is
no separate endpoint setting. The issuer must use HTTPS. Plain HTTP is accepted only
for `http://localhost`/`127.0.0.1` and, for tests, when
`OIDC_ALLOW_HTTP_ISSUER=1` is set on the server (never in production).

## Settings

Settings → **Single sign-on (OIDC)** (administrators only):

| Setting | Meaning |
| --- | --- |
| **Single sign-on** | Master switch. Off by default. |
| **Button text** | What the login page calls the provider, default `Single sign-on`. |
| **Issuer URL** | The provider's issuer, e.g. `https://your-team.cloudflareaccess.com`. Must be HTTPS. |
| **Client id / Client secret** | From the provider. The secret is stored encrypted and is never returned by the API; the card shows only whether one is set. Leave the secret blank when saving to keep the saved one. |
| **Scopes** | Default `openid email profile`. `openid` is required. |
| **Public base URL** | The exact address people open Bosun at. The redirect URI is `<base>/api/auth/oidc/callback`. Leave empty to use Settings → General → *App URL* (or `APP_URL`). Bosun never builds it from the request's `Host` header. |
| **Hint header** | Header that means "this request came through the provider's proxy", default `Cf-Access-Jwt-Assertion`. Empty = no hint behaviour. |
| **OIDC-only mode** | Forward everyone to the provider instead of showing the login page. Requires a successful test sign-in and an enabled local administrator with a password. |
| **Redirect URI** | Read-only; copy it into the provider. |
| **Test sign-in** | Opens the provider in a new tab. Its callback never signs the administrator's browser in; it records that the provider works (`last_test_ok_at`, email and subject). OIDC-only cannot be enabled until a test for the current issuer and client id has succeeded. Changing either value clears the test result and turns OIDC-only off. |

## The hint header

When OIDC is enabled and the configured hint header is **present** on a browser page
load, `/login` forwards to the provider instead of showing the form. Only the
presence of a non-empty header matters: the value is never parsed, logged as
identity, or used to pick a user (security rule R1). An attacker who forges the
header only sends their own browser to the provider's login.

The header name is case-insensitive. To use a different proxy header, change
**Hint header** (for example `X-Forwarded-Auth`); to turn the behaviour off, clear
it. nginx forwards request headers it does not know by default, so
`Cf-Access-Jwt-Assertion` reaches the app unchanged; the bundled configs are checked
by a test. If you have a direct LAN listener that bypasses the provider, you may
strip the header there, but Bosun is safe even if you forget.

API and XHR calls are never redirected, and an already signed-in visitor is never
redirected.

## OIDC-only mode

In OIDC-only mode, `/login` forwards to the provider. The local form is still
reachable:

- `/login?local=1` always shows the password form.
- Every error page and the login page with `?error=` show a **Use a local account**
  link and do not auto-redirect again (loop guard).

Bosun refuses to turn OIDC-only on unless:

1. a **test sign-in succeeded for the current issuer and client id**, and
2. at least one **enabled local administrator with a password** exists.

While OIDC-only is on, Bosun also refuses to delete, disable, demote or remove the
password of the last such local administrator. Add another local administrator
first, or turn OIDC-only off.

## Local fallback and recovery

- `/login?local=1` shows the local password form in every mode.
- **Break-glass switch:** set `OIDC_DISABLE=1` in the container environment and
  restart. OIDC is forced off at startup, the OIDC routes answer `404` with
  `OIDC_DISABLED`, the normal login page appears, and nothing auto-redirects. Remove
  the variable and restart to use the configured settings again. This works even if
  the settings in the database are wrong.

## Troubleshooting

Every failure returns to `/login?error=<code>` with a short-lived `oidc_failed`
cookie so the page does not loop. The message on the page is specific; the same
outcome is written to the audit log with the provider `sub` (never tokens, codes or
secrets).

| `error` | Meaning | What to do |
| --- | --- | --- |
| `provider` | The provider could not be reached, its discovery document was invalid, or it returned an error. | Check the issuer URL, the provider status and the network. The local login still works. |
| `expired` | The sign-in attempt is older than 10 minutes, or the browser did not send the transaction cookie. | Try again. Check that the redirect URI uses the same host and scheme as the public base URL. |
| `state` | The callback did not match this browser's sign-in attempt (stale tab, back button, or a tampered callback). | Start again from `/login`. |
| `exchange` | The provider refused the code exchange (wrong client secret, redirect URI mismatch, code already used, PKCE mismatch). | Re-copy the client secret and check the redirect URI character for character. |
| `signature` | The ID token's signature could not be verified, or it used an unsupported algorithm. | Check that the issuer and JWKS belong together and that the provider signs with RS256, ES256, PS256 or EdDSA. |
| `claims` | The ID token was validly signed but its issuer, audience, `azp`, expiry, `nonce` or subject was wrong. | Check the client id and issuer. A clock skew over 60 seconds can also cause this. |
| `email_unverified` | The provider did not mark the email as verified (or sent none), so Bosun cannot do the first-time link. | Make the provider include a verified email. |
| `ambiguous` | More than one Bosun account uses the email address. | An administrator removes the duplicate or gives the person a unique address. |
| `no_account` | The person authenticated at the provider but has no Bosun account. | Create an account or grant permissions, then let them try again. The page names the email. |
| `disabled` | The matched Bosun account is disabled. | Enable the account, or leave it disabled to keep them out. |
| `unavailable` | OIDC is not configured, not enabled, or forced off (`OIDC_DISABLE=1`). | Check the settings and the environment. |

## Audit log

Each outcome is recorded: `auth.oidc_start`, the normal `auth.login` entry with
`method=oidc` on success, `auth.oidc_login_failed`, `auth.oidc_link` and
`auth.oidc_test`. Details contain the outcome code and the
provider subject; the no-account attempt also records the email and the client IP.
Tokens, authorization codes, the client secret and the PKCE verifier are never
logged.

## Limitations

- Signing out of Bosun does not end the provider session, and signing out at the
  provider does not end Bosun sessions. Sessions expire as they do for local logins.
- Roles are not synchronised from the provider.
- There is no automatic account creation and no pending-request workflow.
