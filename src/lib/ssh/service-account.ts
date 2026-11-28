/** The privileged account Bosun provisions on a host when the caller does not name one. */
export const DEFAULT_SERVICE_ACCOUNT = 'bosun-svc';

/** SAM account names on Windows are capped at 20 characters; the same bound is safe everywhere. */
export const SERVICE_ACCOUNT_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,19}$/;
