# Raised rate limits for a test instance

A throwaway instance that runs automated suites spends its time in two limits:

- the widget action limit, 20 requests a minute per user (`actionRateLimit` in
  `src/lib/utils/rate-limiter.ts`), which also covers exec, power, transfers, API
  terminals and MCP actions;
- the login limit, 5 attempts per address in 15 minutes with a 30-minute lockout, which
  counts logins that are still being checked as well (and the separate 5-attempt
  known-device bucket described in [login-limits.md](login-limits.md));

For such an instance only, set:

```bash
BOSUN_TEST_LIMITS=1
```

This is an environment variable and nothing else: no UI, database setting or API can turn
it on. Only the exact value `1` enables it. Unset, empty, `0`, `true` or anything else
leaves every limit exactly as it is for a normal install.

When it is on, the web process logs one warning at startup:

```
[boot] BOSUN_TEST_LIMITS=1 is set: the widget action and login rate limits are raised. ...
```

| Limit | Normal | With `BOSUN_TEST_LIMITS=1` |
| --- | --- | --- |
| Widget actions per user | 20 / minute | 1000 / minute |
| Login attempts per address | 5 / 15 minutes, 30-minute lockout | 100 / 15 minutes, 30-minute lockout |
| Login attempts per account | 10 / 15 minutes | 200 / 15 minutes |
| Known-device attempts (user + device) | 5 / 15 minutes, 30-minute lockout | 100 / 15 minutes, 30-minute lockout |

Every limit stays finite and nothing else changes: authentication, permissions, MFA, the
audit log and the other limiters (SSH, OIDC, API key, MFA, password reset, WebSocket
messages) keep their normal values.

The limits live in the web app, which is the only process that enforces them; the ws
server has its own separate terminal-message limit and no login or widget action path.

Do not set this variable on a real install. It is deliberately absent from the compose
files, `.env.example` and the README.
