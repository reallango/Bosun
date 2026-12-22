# OIDC login with a header hint and a local fallback: implementation guide

A standalone guide for any developer or coding agent. It describes how to add "sign in with your company identity provider" to an existing application, in a way that is safe, easy for users, and does not lock anybody out. It was designed for Bosun (a self-hosted homelab dashboard) with Cloudflare Access as the provider, but nothing here is specific to Bosun or Cloudflare. Replace "the app" with your software and "the provider" with any OpenID Connect provider.

How to use this document: hand it to a developer or coding agent together with a short request such as *"Implement the OIDC login described in this guide in <project>. Use the defaults in section 12 unless I say otherwise."* Section 12 lists every decision that belongs to the product owner, with a recommended default for each.

---

## 1. What this gives you

1. **One-click (really zero-click) sign-in.** If the request arrived through the identity provider's front door, the app starts the OIDC login by itself. No button, no extra page.
2. **A configurable header hint.** The app looks for one configurable HTTP request header (default `Cf-Access-Jwt-Assertion`). If it is present, the request "probably came through the provider's proxy", so the app redirects to the provider. The header is a hint about where to send the browser. It is never an identity.
3. **A real OIDC handshake.** Authorization-code flow with PKCE, with every token claim and the token signature verified. The app trusts only the result of that handshake.
4. **OIDC-only mode.** If OIDC is the only enabled sign-in method, visiting the app forwards straight to the provider, with no login page.
5. **A local fallback that always works.** A local administrator password login stays reachable, even when the provider is down or misconfigured, and even in OIDC-only mode.
6. **Account mapping.** A verified provider identity is mapped to a local account and role. Unknown people get a defined, safe outcome.

## 2. Non-negotiable security rules

These are the rules a reviewer should check first. Each one has a test in section 11.

- **R1. The header is never proof of identity.** Whatever is in the hint header (a JWT, an email, anything) must not create a session, must not select a user, and must not be trusted for authorization. Its only effect is to choose "redirect to the provider" over "show the login page". An attacker who forges it gains nothing except being sent to the provider's login.
- **R2. Trust only the verified ID token.** A session is created only after the app itself exchanged the authorization code at the token endpoint and validated the returned ID token (signature, issuer, audience, expiry, nonce).
- **R3. Verify the signature even though the token came over TLS from the token endpoint.** The OIDC specification allows skipping it in that one case. Do not skip it: it protects against misconfiguration, proxies that rewrite responses, and future refactors.
- **R4. Local fallback cannot be disabled by the provider or by a config mistake.** There is always at least one working way in that does not depend on the provider (section 8).
- **R5. No open redirects, no login CSRF, no replay.** `state`, `nonce` and PKCE are mandatory; the post-login destination is validated.
- **R6. Fail closed.** Any validation failure ends in "sign-in failed" plus a visible way to use the local login. Never fall back to "let them in".
- **R7. Auto-redirect must never loop.** After any failed OIDC attempt the app shows the login page (with the error) and does not redirect automatically again until the user asks.

## 3. Vocabulary

- **Provider / IdP**: the OpenID Connect server (Cloudflare Access, Keycloak, Authentik, Entra ID, Google, Okta, ...).
- **RP (relying party)**: your app, registered at the provider as an OIDC client.
- **Hint header**: the configurable request header (default `Cf-Access-Jwt-Assertion`).
- **ID token**: the signed JWT the provider returns that says who signed in.
- **Local account**: a user record in your app, with a role.

## 4. The pieces

### 4.1 Configuration (all editable by an administrator in the app; secrets stored encrypted)

| Setting | Default | Meaning |
|---|---|---|
| `oidc.enabled` | off | Master switch for OIDC sign-in. |
| `oidc.issuer` | none | Issuer URL. The app downloads `<issuer>/.well-known/openid-configuration` and learns every endpoint from it. Do not hard-code endpoints. |
| `oidc.client_id` | none | Client id registered at the provider. |
| `oidc.client_secret` | none | Client secret (store encrypted, never return it from the API, show "set" or "not set"). |
| `oidc.scopes` | `openid email profile` | Add `groups` only if group mapping is used. |
| `oidc.public_base_url` | derived from the app's configured external URL | Used to build the redirect URI. Must exactly match what is registered at the provider. Never build it from the `Host` header (a forged `Host` would redirect tokens to an attacker). |
| `oidc.hint_header` | `Cf-Access-Jwt-Assertion` | Name of the header that means "this request came through the provider's proxy". Empty = no hint (never auto-redirect because of a header). Header names are case-insensitive. Validate against the HTTP token grammar. |
| `oidc.only` | off | "OIDC is the only sign-in method": forward everyone to the provider, no login page. Local fallback stays available (section 8). |
| `oidc.auto_provision` | off | Create a local account for an unknown but authenticated person (section 7). |
| `oidc.default_role` | the least-privileged role | Role for auto-provisioned accounts. |
| `oidc.allowed_email_domains` | empty | If auto-provisioning is on, only these domains may be provisioned. |
| `oidc.group_role_map` | empty | Optional mapping from a provider group claim to a role. |
| `oidc.skip_local_mfa` | on | OIDC logins do not ask for the app's own second factor (the provider already did). |

Environment-level recovery switch (not in the UI): `OIDC_DISABLE=1` forces OIDC off at startup, so an operator with shell access can always recover from a misconfiguration (section 8).

### 4.2 Provider registration (done once, by the administrator)

Register the app at the provider as an OIDC client of type "web application / confidential client":

- Redirect URI: `<public_base_url>/api/auth/oidc/callback` (exact match, HTTPS in production).
- Grant: authorization code. Response type `code`. PKCE `S256` enabled if the provider has the option.
- Scopes: `openid email profile` (plus `groups` if used).
- Copy the issuer URL, client id and client secret into the app's settings.

Cloudflare Access: create a **SaaS application** of type OIDC (Zero Trust, Access, Applications). Cloudflare shows the client id, client secret and the issuer / discovery URL. Add an Access policy that says who may use it (this is the first gate; the app's account mapping is the second). If the app itself also sits behind a Cloudflare Access **self-hosted** application, requests will carry `Cf-Access-Jwt-Assertion`, and that is exactly the hint this guide uses.

### 4.3 Endpoints in the app

| Route | Purpose |
|---|---|
| `GET /api/auth/oidc/start?next=<path>` | Begins the flow: creates `state`, `nonce` and the PKCE verifier, stores them, redirects to the provider's authorization endpoint. |
| `GET /api/auth/oidc/callback` | The provider returns here with `code` and `state`. Does the full validation and creates the session. |
| `GET /api/auth/methods` | Public. Tells the login page what to show: `{ oidc: bool, only: bool, local: true }`. Never includes secrets or the issuer's details beyond a display name. |
| `GET /login` | The login page. Decides about auto-redirect (section 5). |
| `GET /login?local=1` (or `/login/local`) | The local login form, always reachable (section 8). |
| Settings API | Admin-only read/write for the table in 4.1. |

## 5. The decision on the login page: should we redirect automatically?

Run this on the server (or in the first lines of the page) before rendering the login form. "Local requested" means the URL has `?local=1` or the previous attempt failed (see the loop guard).

```
function loginPageDecision(request):
    if not oidcConfiguredAndEnabled():         return SHOW_LOGIN_FORM
    if request.has("local") or request.has("error"): return SHOW_LOGIN_FORM   # user asked, or last attempt failed (loop guard, R7)
    if settings.only:                          return REDIRECT_TO_OIDC_START(next)  # OIDC-only mode
    if hintHeaderPresent(request):             return REDIRECT_TO_OIDC_START(next)  # the hint: came through the provider
    return SHOW_LOGIN_FORM
```

Details that matter:

- `hintHeaderPresent` is only "is a non-empty header with the configured name present". Do **not** parse or trust its value for anything (R1). You may log that the hint was seen.
- Only redirect for browser page loads (`GET`, `Accept: text/html`). Never redirect API calls or XHR; they keep getting `401`.
- If a user is already signed in, skip all of this.
- When the form is shown while OIDC is configured (no hint, not OIDC-only), show a secondary button "Sign in with <provider name>" so LAN users can still choose it.
- The loop guard (R7): on any failure, the callback sends the user to `/login?error=<code>`; the presence of `error` suppresses auto-redirect. Also set a short-lived cookie `oidc_failed=1` (a few minutes) so a stale bookmark or a back button does not restart the redirect immediately.
- Pass the original destination as `next`, validated by the rules in 6.1.

## 6. The OIDC handshake in detail

### 6.1 `GET /api/auth/oidc/start`

1. Load settings; refuse if OIDC is disabled.
2. Validate `next`: it must be a relative path starting with a single `/` (not `//`, not a scheme, no backslashes, no control characters), else use `/`. This is what prevents open redirects (R5).
3. Generate with a cryptographically secure random source: `state` (32 bytes), `nonce` (32 bytes), PKCE `code_verifier` (32 to 96 bytes, base64url). Compute `code_challenge = base64url(SHA256(code_verifier))`.
4. Save `{state, nonce, code_verifier, next, created_at}` so the callback can find it. **Recommended: a sealed (encrypted and authenticated) cookie** named e.g. `oidc_tx`, with `HttpOnly`, `Secure` (in production), `Path=/api/auth/oidc`, `Max-Age=600`, and **`SameSite=Lax`**.
   - Lax, not Strict: the provider sends the browser back with a cross-site navigation, and a Strict cookie would not be sent.
   - A sealed cookie keeps the app stateless, so it works with several app instances behind a load balancer (the callback may land on a different node than the start).
   - If you prefer server-side storage, use a table with an expiry and delete the row on first use.
5. Redirect (302) to the provider's `authorization_endpoint` (from discovery) with: `response_type=code`, `client_id`, `redirect_uri`, `scope`, `state`, `nonce`, `code_challenge`, `code_challenge_method=S256`.

### 6.2 `GET /api/auth/oidc/callback`

Do the steps in this order and stop at the first failure.

1. If the query has `error`, redirect to `/login?error=provider` (log `error` and `error_description` server-side; do not echo them to the page).
2. Read and unseal `oidc_tx`; delete it immediately (single use). Missing or expired: fail `expired`.
3. Compare `state` from the query with the stored one using a constant-time comparison. Mismatch: fail `state` (login CSRF, R5).
4. Exchange the code: `POST token_endpoint` (backchannel, TLS verified) with `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier`, and the client credentials (`client_secret_basic` or `client_secret_post`, whichever discovery says is supported). Use a short timeout (5 to 10 s) and no redirects. Failure: fail `exchange`.
5. Take `id_token` from the response. **Verify it fully (R2, R3):**
   - Parse the JOSE header. Allow only asymmetric algorithms you expect: `RS256`, `ES256` (and `PS256`, `EdDSA` if needed). Reject `none` and every `HS*` algorithm (algorithm confusion attack).
   - Fetch the provider's keys from `jwks_uri` (from discovery). Select the key by `kid`. If the `kid` is unknown, refresh the key set once (rate-limited, for example at most once per minute) and retry; then fail `signature`. Cache keys in memory with a TTL of about an hour.
   - Verify the signature.
   - `iss` equals the configured issuer exactly.
   - `aud` contains your `client_id` (and if `aud` has several values, `azp` must equal your `client_id`).
   - `exp` is in the future, `iat`/`nbf` not in the future, allowing about 60 s clock skew.
   - `nonce` equals the stored nonce (constant-time).
   - `sub` is present and non-empty.
   - Optional: `auth_time`/`max_age` if you asked for a fresh login.
6. Read identity claims from the verified ID token (and, only if needed, from the userinfo endpoint using the access token; the `sub` from userinfo must equal the ID token's `sub`). Never read identity from the hint header.
7. Map to a local account (section 7). Outcomes: signed in, or a clear refusal.
8. Create the session exactly like a normal login does (same cookie, same lifetime, same session table, same audit log entry with method `oidc`). Do not invent a second session mechanism.
9. Because the session cookie may be `SameSite=Strict` (it is a good idea), a redirect that continues a cross-site navigation will not carry it. Therefore: respond with a small `200` HTML page that sets the cookies and then navigates with a meta refresh or script to `next` (same-site navigation, cookie is sent). Do not answer with a bare 302 to the app's home page.
10. Never put tokens in URLs. Do not store the provider's access or refresh tokens unless you need them later; the app has its own session.

### 6.3 What the app must not do

- Do not accept an ID token from the browser (implicit flow) or in a query string.
- Do not use the `email` claim before checking `email_verified`.
- Do not use the provider's access token as the app's session.
- Do not log tokens, codes, secrets or the verifier. Log outcome codes and the `sub`.

## 7. Mapping provider users to local accounts and roles

The provider answers "who is this?". The app still decides "what may they do?".

### 7.1 Stable identity

Link by **(`iss`, `sub`)**, which never changes, not by email (emails change and can be reassigned). Keep a table:

```
oidc_identities(id, user_id, issuer, subject, email_at_link_time, created_at, last_login_at,
                UNIQUE(issuer, subject))
```

### 7.2 Login algorithm

```
identity = verified token claims (iss, sub, email, email_verified, name, groups)

1. link = find oidc_identities where issuer=iss and subject=sub
   if link exists:
       user = link.user
       if user missing or disabled:             REFUSE("account disabled")
       -> SIGN IN (update last_login_at; optionally refresh role from groups, 7.4)

2. no link yet (first time this person signs in with OIDC):
   if email missing or email_verified != true:  REFUSE("email not verified")
   candidates = local users whose email equals identity.email (case-insensitive)
   if exactly one candidate:
       user = candidate
       if disabled:                              REFUSE("account disabled")
       create the link (iss, sub) -> user       # first-time linking by verified email
       -> SIGN IN
   if more than one candidate:                  REFUSE("ambiguous: ask an administrator")   # never guess
   if none:                                     go to 7.3
```

Security notes: first-time linking by email is only safe because the provider verified the email and the provider is one you chose and configured. If your provider allows self-registration with unverified emails, require `email_verified`. If you want the strictest option, never link by email: require an administrator to pre-link accounts.

### 7.3 An authenticated person with no local account

Pick one of three behaviours (a setting; the default is the first):

1. **Refuse (default, safest).** Show: "You signed in as <email> but have no account here. Ask an administrator to add you." Keep the local login link visible. Audit-log the attempt, including email and `sub`.
2. **Auto-provision.** Create a local account on the spot, with `oidc.default_role` (the least-privileged role), `username` derived from the email local part (made unique), no usable local password (store a random, unguessable hash so password login cannot succeed), and link it. Optional guard: only if the email domain is in `oidc.allowed_email_domains`. Audit-log the creation.
3. **Pending request.** Create a disabled "pending" account and notify administrators to approve or reject it (more work, best for shared installations).

Never give an auto-provisioned account an elevated role from anything other than an explicit, verified group mapping (7.4).

### 7.4 Roles

- Default: the role is whatever the local account already has; administrators manage roles in the app as before. The provider does not change roles.
- Optional group mapping: if the ID token (or userinfo) has a `groups` claim, `oidc.group_role_map` maps group names to roles (`{"bosun-admins": "admin", "bosun-ops": "operator"}`). Use the highest matching role. Apply on every login (so removing someone from the group lowers their role at the next sign-in) or only at provisioning time; make that a setting. If no group matches, keep the existing role (or the default for new accounts). Never grant `admin` unless a group explicitly maps to it.

### 7.5 The app's own second factor

If the app has its own MFA, skip it for OIDC logins by default (`oidc.skip_local_mfa`), because the provider already enforced MFA. Make it a setting for organisations that want both.

### 7.6 Accounts that have both a password and OIDC

Allowed by default. Optionally add a per-user flag "SSO only" that disables that user's password login (but never for the last local administrator, see section 8).

### 7.7 Offboarding

Disabling a user in the app takes effect at the next request (the existing session check should already do that). Removing someone at the provider stops new logins immediately but does not end existing app sessions; keep the app's session lifetime short (hours, not weeks) or add a periodic re-check, and offer "sign out everywhere" for administrators.

## 8. The local fallback (never lock yourself out)

Requirements:

1. **Always reachable.** `/login?local=1` (or `/login/local`) always renders the local login form, in every mode, including OIDC-only. The loop guard (R7) and the explicit `local` parameter both bypass auto-redirect.
2. **Local administrators are never subject to OIDC-only.** In OIDC-only mode the *forwarding* is the default behaviour, but password login for local accounts still works through the local URL. At least one local administrator with a password must exist. Refuse to save "OIDC only" unless such an administrator exists and has a password.
3. **Visible when things go wrong.** Every OIDC error page and the login page with `?error=` show a plain link "Use a local account".
4. **Provider down.** Discovery or JWKS fetch failures produce `/login?error=provider` with the local form, never a blank page or an endless spinner. Cache the discovery document and keys so a short outage of the provider does not break sign-ins that only need cached keys.
5. **Break-glass switch.** `OIDC_DISABLE=1` (environment variable or command-line flag), read at startup, turns OIDC off entirely so an operator with host access can fix a bad setting. Document it in the admin guide.
6. **Test before enforcing.** When an administrator turns on OIDC-only, offer a "test sign-in" first (opens the provider flow in a new tab) and keep the setting off until that succeeded once.
7. **Rate-limit the local login** exactly as before; OIDC does not change that.

## 9. Behind proxies, Cloudflare and clusters

- Build the redirect URI from the configured `public_base_url`, not from request headers.
- The client IP for rate limiting and audit must still come from the app's trusted-proxy logic. The hint header says nothing about the IP.
- Header names are case-insensitive; proxies may add or strip headers. Strip the hint header at your edge if the request did not actually pass through the provider (for example, a direct LAN listener can drop it), but remember the app must be safe even if you forget (R1).
- Several app instances: the sealed `oidc_tx` cookie and cached keys per instance make the flow stateless. Session storage is whatever the app already uses.
- Cloudflare Access specifics: the SaaS OIDC application and the self-hosted Access application are two different Access applications. The hint header exists on requests that passed the self-hosted application. The OIDC handshake talks to the SaaS application. When the browser already has a Cloudflare Access session, the authorization redirect completes silently, which is what makes the sign-in feel automatic.
- On a LAN, requests do not carry the header, so users see the normal login page and may click "Sign in with ..." if they want.

## 10. Implementation notes by platform

- Prefer a maintained OIDC client library for the handshake and JWT verification instead of writing it from scratch: Node (`openid-client`, `jose`), Python (`Authlib`, `python-jose`/`PyJWT` with `cryptography`), Java/Kotlin (Spring Security OAuth2 client, `nimbus-jose-jwt`), .NET (`Microsoft.AspNetCore.Authentication.OpenIdConnect`), Go (`coreos/go-oidc`, `golang.org/x/oauth2`), PHP (`jumbojett/openid-connect-php`, `league/oauth2-client`), Ruby (`omniauth_openid_connect`). Check that the library enforces every item in 6.2 step 5; configure it explicitly if it does not do so by default.
- If you write the validation yourself, use a JOSE library for the signature and still perform the claim checks explicitly.
- Static sites and SPAs without a backend: do not do the code exchange in the browser with a client secret. Use a small backend (or an authenticating reverse proxy such as oauth2-proxy) that performs this guide's server side and issues the app's session cookie.
- Pure APIs: keep bearer or API-key authentication for machines; OIDC is for people using a browser.
- Mobile or desktop apps: use the system browser, authorization code with PKCE, and a custom-scheme or loopback redirect URI.
- Secrets: encrypt the client secret at rest with the app's existing secret store; show only "set" or "not set" in the UI; support rotation (accept a new secret without downtime).

## 11. Test plan (write these as automated tests where possible)

Handshake and validation (use a local fake provider or a recorded provider with a test key pair):

- Happy path ends in a session for the mapped user.
- Tampered ID token (flip one byte): rejected (`signature`).
- Signed with another key, or `alg: none`, or `HS256` signed with the public key: rejected.
- Wrong `iss`, wrong `aud`, `azp` mismatch, expired, `nbf` in the future, missing `sub`, wrong `nonce`: each rejected.
- Wrong or missing `state`; replayed callback (second use of the same transaction); expired transaction cookie: rejected.
- Code exchange fails or times out: shows the login page with an error and the local link.
- Unknown `kid` triggers exactly one key refresh and then succeeds or fails cleanly; a flood of unknown `kid` values does not hammer the provider.
- `next` values `//evil.example`, `https://evil.example`, `/\evil.example`, and control characters all fall back to `/`.

The hint header:

- With `Cf-Access-Jwt-Assertion` (or the configured name) set to garbage, a valid-looking JWT, an admin's email, or empty: the only effect is the redirect to the provider; no session, no user selection.
- Changing `oidc.hint_header` to `X-Forwarded-Auth` makes that header the hint and stops reacting to the old one. Empty setting: no hint redirect at all.
- API and XHR requests with the header are not redirected.

Modes and fallback:

- No hint, OIDC not only: normal login page plus the provider button.
- OIDC-only: `/login` forwards; `/login?local=1` shows the local form and password login works.
- After a failed callback: `/login?error=...` is shown and does not redirect again (no loop).
- Provider unreachable: login page loads, local login works.
- `OIDC_DISABLE=1`: OIDC routes return 404 or disabled, the normal login page appears.
- Cannot enable OIDC-only without a local admin that has a password.

Mapping:

- Linked identity signs in even after the user's email changed.
- First sign-in links by verified email when exactly one local account matches.
- Unverified email: refused. Two accounts with the same email: refused.
- Disabled account: refused, both when linked and when matched by email.
- No account: refuse (default); with auto-provision on, an allowed domain creates a least-privileged account, a disallowed domain is refused.
- Group mapping: grants the highest mapped role, never `admin` without an explicit mapping, lowers the role after group removal if "refresh on login" is on.
- Auto-provisioned account cannot log in with a password.
- OIDC login skips the local second factor (default) and requires it when `skip_local_mfa` is off.

Operations:

- Audit log has an entry for every success and failure, with method, outcome code, `sub` and IP, and never contains tokens or secrets.
- Secrets are not returned by the settings API and do not appear in logs.

## 12. Decisions for the product owner, with recommended defaults

| # | Decision | Options | Recommended |
|---|---|---|---|
| 1 | User with a provider account but no local account | refuse / auto-provision / pending approval | Refuse, with auto-provision as an opt-in per domain |
| 2 | How to link an identity to a local account | by verified email at first login, then (iss, sub) / only by administrator pre-link | Verified email at first login, then lock to (iss, sub) |
| 3 | Where roles come from | the local account / provider group claim | Local account; group mapping optional, off by default |
| 4 | The app's own MFA for OIDC logins | skip / require too | Skip |
| 5 | Provider logout | local sign-out only / also end the provider session | Local sign-out only (document it) |
| 6 | Local login link visibility | always shown under the button / only on error and at `?local=1` | Visible as a small link on the login page and on every error |
| 7 | Where the settings live | admin UI / environment variables / both | Admin UI, with the recovery environment variable |
| 8 | Session lifetime for OIDC logins | same as local / shorter | Same as local |
| 9 | Hint header | one header / list of headers | One configurable header, default `Cf-Access-Jwt-Assertion` |

## 13. Implementation checklist (copy into the ticket)

- [ ] Settings model and admin UI (table 4.1), secret stored encrypted, secret never returned.
- [ ] Discovery and JWKS client with caching, timeouts and refresh limits.
- [ ] `/api/auth/oidc/start` with state, nonce, PKCE, sealed `SameSite=Lax` transaction cookie, validated `next`.
- [ ] `/api/auth/oidc/callback` with every check in 6.2, single-use transaction, constant-time comparisons.
- [ ] Identity table and the mapping algorithm (7.2 to 7.4), including the "no account" behaviour.
- [ ] Session creation through the existing mechanism, plus the intermediate 200 page for Strict cookies.
- [ ] Login page decision logic (section 5) including the configurable header, OIDC-only forward and the loop guard.
- [ ] Public `/api/auth/methods` endpoint.
- [ ] Local fallback route, last-local-admin guard, break-glass environment variable.
- [ ] Audit events and rate limiting.
- [ ] Automated tests from section 11 pass.
- [ ] Administrator documentation: provider registration steps, settings, recovery.
- [ ] Manual test against the real provider on a staging copy before enabling OIDC-only in production.

## 14. Common mistakes to avoid

- Treating the presence or content of the hint header as authentication.
- Building the redirect URI from the incoming `Host` header.
- Skipping `nonce`, `state` or PKCE because "the code flow is already safe".
- Accepting `alg: none`, or accepting `HS256` tokens validated with a public key.
- Matching accounts by email without `email_verified`, or by an unverified provider claim.
- Auto-redirecting on every `401`, which produces redirect loops when the provider is down.
- Hiding the local login completely, then being locked out when the provider is misconfigured.
- Storing provider tokens in `localStorage` or putting them in URLs.
- Using a Strict session cookie and then redirecting straight after a cross-site return (the first page load arrives without the session).

---

## 15. Appendix: Reference implementation: Bosun

This branch (`feature/oidc-login`) implements sections 2 to 9 and 13 with the
section 12 decisions settled as: refuse unknown people, link by verified email then
lock to (`iss`, `sub`), no provider roles, skip local MFA, local sign-out only,
local link visible on the form and on every error, settings in the admin UI plus
`OIDC_DISABLE`, the same session lifetime as a local login, and one configurable
hint header.

**Library and settings**

| File | Purpose |
| --- | --- |
| `src/lib/auth/oidc/rules.ts` | `next` validation, issuer/public-base/header/scope/name validation, constant-time compare, header-presence check. |
| `src/lib/auth/oidc/settings.ts` | Reads/writes `oidc.*` in `app_config`; defaults; `OIDC_DISABLE`; redirect URI from the configured base URL; test-sign-in matching; local-admin count. |
| `src/lib/auth/oidc/tx.ts` | `oidc_tx` sealed with `jose` JWE, HKDF-derived from the shared `AUTH_SECRET` so any node can unseal it. |
| `src/lib/auth/oidc/provider.ts` | Discovery/JWKS caches, 8 s fetch timeout, no redirects, 512 KiB cap, code exchange, full ID token verification with `jose` (RS256/ES256/PS256/EdDSA only). |
| `src/lib/auth/oidc/identity.ts` | `(iss, sub)` lookup, first-time link by exactly one verified email, disabled/ambiguous/no-account outcomes. |
| `src/lib/auth/oidc/login-page.ts` | The section 5 decision, the hint-presence helper and the error texts. |
| `src/lib/auth/oidc/responses.ts` | `OIDC_DISABLED` 404, failure redirect with `oidc_failed`, the 200 HTML navigation page, the test result page. |
| `src/lib/auth/session.ts` | `establishSession` returns the tokens; `applySessionCookies` puts them on a JSON or HTML response. `startSession` behaviour is unchanged. |
| `src/lib/auth/user-rules.ts` | `checkLastLocalAdmin` guard used while OIDC-only is on. |
| `src/lib/db/migrations/index.ts` | Migration 43 `oidc_identities` (unique `(issuer, subject)`, FK cascade, index). |

**Routes and UI**

| Route/file | Purpose |
| --- | --- |
| `GET /api/auth/methods` | Public `{ local: true, oidc: { enabled, display_name, only } \| null }`. |
| `GET /api/auth/oidc/start` | Section 6.1, plus `?test=1` (administrator only). |
| `GET /api/auth/oidc/callback` | Section 6.2, the test flow, the 200 HTML interstitial, every failure redirect. |
| `GET/PUT /api/settings/oidc` | Admin-only settings, secret sealed and never returned, OIDC-only gating. |
| `src/app/(auth)/login/page.tsx` | Server-side decision; forwards only browser page loads; passes the display name and error text. |
| `src/components/settings/LoginForm.tsx` | Provider button, local link, error box, unchanged password form. |
| `src/components/settings/OidcSettingsCard.tsx` | Settings card, redirect URI, test sign-in button and result. |
| `docs/oidc-login.md` | Administrator guide: provider registration, settings, hint header, OIDC-only, recovery, troubleshooting. |

**Tests** (vitest): `rules.test.ts`, `settings.test.ts`, `tx.test.ts`,
`provider.test.ts`, `identity.test.ts`, `login-page.test.ts`, `nginx.test.ts`,
`handshake.test.ts` (real local fake provider and in-memory database),
`src/app/api/settings/oidc/route.test.ts`, `src/app/api/users/[userId]/route.oidc.test.ts`,
`src/lib/db/migrations/oidc-identities.test.ts`, the login page test and the two
component tests. The fake provider (`test/fake-oidc-provider.ts`) signs real RS256
and ES256 tokens and serves discovery, JWKS, authorization and token endpoints over
a local HTTP server.
