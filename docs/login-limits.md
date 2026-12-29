# Sign-in limits and known devices

Bosun limits password sign-ins in the web process. Every failed attempt is written to
the audit log; successes are not counted against the limits and do not clear them.

| Bucket | Key | Failures | Window | Lockout |
| --- | --- | --- | --- | --- |
| Address | client address (after `TRUSTED_PROXIES`) | 5 | 15 minutes | 30 minutes |
| Account | username, case-insensitive | 10 | 15 minutes | none |
| Known device | user id + device id from the signed cookie | 5 | 15 minutes | 30 minutes |

The address limit protects one network: a shared router, reverse proxy or tunnel is one
address, so five failures from any of its users lock it for everybody. The account limit
slows guessing spread over many addresses; it has no lockout, so a single burst delays the
owner for at most about 15 minutes (a sustained flood can keep delaying them, as today).
Attempts that are still being checked reserve a slot, so a burst cannot run more password
checks than the limit.

## The known-device cookie

After a complete successful password sign-in, Bosun sets `bosun_device`. When the account
has a second factor, it is set only after the second factor succeeds. The cookie contains
a random device id, the user id, the issue time and two keyed tags: one for the username
and one for the current password hash. The whole value is signed with HMAC-SHA-256 using a
key derived from the cluster-wide `AUTH_SECRET` with a separate label, so every node with
the same secret accepts it. The cookie is:

- `HttpOnly`, `SameSite=strict` and `Secure` when `COOKIE_SECURE=true`, exactly like the
  session cookies;
- valid for 90 days and renewed at every successful password sign-in (after MFA when
  the account has one);
- kept across sign-out (it is not a session and never authenticates anything);
- bound to the current password, so changing or resetting the password invalidates it. The
  password tag is an HMAC with a secret key, never a usable digest of the stored hash;
- able to hold up to five users, for a browser that several people share.

At sign-in, a cookie that is valid for the account being signed in to uses its own
device bucket for permission: 5 failures in 15 minutes, then that device is locked for 30
minutes. A lockout caused by other people on the same address does not block it, as long as
the account bucket is not full. The account bucket always applies: when it is full, the
known device gets the same 429 as anybody. If the device bucket is locked, or the cookie is
not valid for this account, the attempt falls back to the normal address and account path.
A cookie for user A gives nothing when signing in as user B.

Known-device failures count on the account bucket and, when the address was not already
locked, on the address bucket. While the address is locked they are not added to the
address bucket, because a stranger attempt in that state is refused without recording;
adding them would renew the lockout for the other people behind the address. A cookie
thief therefore gains only a way past an address lockout, within the account limit of 10
failures per 15 minutes. Someone flooding an account can still delay its owner by up to 15
minutes, exactly as today. A first sign-in from a new device on a locked address still
waits for the address lockout.

Malformed, forged, oversized or expired cookies are treated as not known. They never cause
an error and never grant anything. OIDC sign-ins do not set the cookie; it is for password
accounts.

The bucket is in memory in the web process, like the other login limits, so a restart
clears it.
