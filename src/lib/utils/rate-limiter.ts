/**
 * In-memory sliding-window rate limiter with optional lockout.
 *
 * Each bucket tracks failed attempt timestamps per key, plus the attempts that
 * are still being checked. When a key reaches `maxAttempts` inside `windowMs`
 * it is refused; if `lockoutMs` > 0 it is also locked out for that long. A
 * lockout is kept until it expires, even after the attempts that caused it have
 * aged out of the window (previously the cleanup pass dropped the whole entry
 * once attempts aged out, so a 30-minute login lockout ended after the
 * 15-minute window).
 *
 * An attempt that is still being checked reserves a slot (`begin`) so a burst
 * cannot get more than `maxAttempts` checks at once, but it does not count as a
 * failure until it is settled. Only real failures start a lockout.
 */

export interface RateLimitConfig {
  maxAttempts: number;
  windowMs: number;
  lockoutMs: number;
}

interface RateLimitEntry {
  attempts: number[];
  /** Attempts reserved by begin() and not settled yet. */
  pending: number;
  lockedUntil?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remainingAttempts: number;
  lockedUntil?: number;
  retryAfterMs?: number;
  /** Refused only because other attempts for this key are still being checked. */
  inProgress?: boolean;
}

/** Short retry for a request refused only because of attempts in progress. */
export const IN_PROGRESS_RETRY_MS = 2_000;

export class RateLimiter {
  private entries = new Map<string, RateLimitEntry>();
  private lastCleanup = 0;

  constructor(private readonly config: RateLimitConfig, private readonly now: () => number = Date.now) {}

  /** Drop aged-out attempts; keep entries that are still locked out or in progress. */
  cleanup(): void {
    const now = this.now();
    for (const [key, entry] of Array.from(this.entries.entries())) {
      entry.attempts = entry.attempts.filter(t => now - t < this.config.windowMs);
      const locked = entry.lockedUntil !== undefined && entry.lockedUntil > now;
      if (!locked) entry.lockedUntil = undefined;
      if (entry.attempts.length === 0 && entry.pending === 0 && !locked) this.entries.delete(key);
    }
    this.lastCleanup = now;
  }

  private maybeCleanup(): void {
    if (this.now() - this.lastCleanup > Math.min(this.config.windowMs, 60_000)) this.cleanup();
  }

  /** Check whether `key` may make another attempt (does not record one). */
  check(key: string): RateLimitResult {
    this.maybeCleanup();
    const now = this.now();
    const entry = this.entries.get(key) || { attempts: [], pending: 0 };

    if (entry.lockedUntil && now < entry.lockedUntil) {
      return { allowed: false, remainingAttempts: 0, lockedUntil: entry.lockedUntil, retryAfterMs: entry.lockedUntil - now };
    }

    const recent = entry.attempts.filter(t => now - t < this.config.windowMs);
    if (recent.length >= this.config.maxAttempts) {
      if (this.config.lockoutMs > 0) {
        entry.lockedUntil = now + this.config.lockoutMs;
        this.entries.set(key, entry);
        return { allowed: false, remainingAttempts: 0, lockedUntil: entry.lockedUntil, retryAfterMs: this.config.lockoutMs };
      }
      const oldest = Math.min(...recent);
      return { allowed: false, remainingAttempts: 0, retryAfterMs: Math.max(0, oldest + this.config.windowMs - now) };
    }

    const remaining = this.config.maxAttempts - recent.length - entry.pending;
    if (remaining <= 0) {
      return { allowed: false, remainingAttempts: 0, retryAfterMs: IN_PROGRESS_RETRY_MS, inProgress: true };
    }
    return { allowed: true, remainingAttempts: remaining };
  }

  record(key: string): void {
    const entry = this.entries.get(key) || { attempts: [], pending: 0 };
    entry.attempts.push(this.now());
    this.entries.set(key, entry);
  }

  /** Check and, if allowed, record in one step. */
  consume(key: string): RateLimitResult {
    const result = this.check(key);
    if (result.allowed) {
      this.record(key);
      result.remainingAttempts -= 1;
    }
    return result;
  }

  /** Reserve a slot for one attempt that is about to be checked. */
  begin(key: string): RateLimitResult {
    const result = this.check(key);
    if (!result.allowed) return result;
    const entry = this.entries.get(key) || { attempts: [], pending: 0 };
    entry.pending += 1;
    this.entries.set(key, entry);
    return { allowed: true, remainingAttempts: result.remainingAttempts - 1 };
  }

  /** Release a slot reserved by begin(); `failed` counts it against the limit. */
  settle(key: string, failed: boolean): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    const now = this.now();
    if (entry.pending > 0) entry.pending -= 1;
    if (failed) {
      entry.attempts.push(now);
      const failures = entry.attempts.filter(t => now - t < this.config.windowMs).length;
      if (this.config.lockoutMs > 0 && failures >= this.config.maxAttempts) {
        entry.lockedUntil = now + this.config.lockoutMs;
      }
    }
    if (entry.attempts.length === 0 && entry.pending === 0 && !(entry.lockedUntil && entry.lockedUntil > now)) {
      this.entries.delete(key);
    }
  }

  reset(key: string): void {
    this.entries.delete(key);
  }

  size(): number {
    return this.entries.size;
  }
}

/**
 * Test-only switch for a throwaway instance that runs automated suites: only
 * BOSUN_TEST_LIMITS=1 turns it on (docs/test-limits.md). Environment only, so
 * no UI, database setting or API can raise the limits.
 */
export function testLimitsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.BOSUN_TEST_LIMITS === '1';
}

/** `base` normally, `raised` when the test-only switch is on. */
function limitConfig(base: RateLimitConfig, raised: RateLimitConfig): RateLimitConfig {
  return testLimitsEnabled() ? raised : base;
}

export const loginRateLimit: RateLimitConfig = limitConfig(
  { maxAttempts: 5, windowMs: 15 * 60 * 1000, lockoutMs: 30 * 60 * 1000 },
  { maxAttempts: 100, windowMs: 15 * 60 * 1000, lockoutMs: 30 * 60 * 1000 },
);
const sshRateLimit: RateLimitConfig = { maxAttempts: 60, windowMs: 60 * 1000, lockoutMs: 0 };
const apiRateLimit: RateLimitConfig = { maxAttempts: 120, windowMs: 60 * 1000, lockoutMs: 0 };
/** Destructive/admin actions (container control, model pull/delete). */
const actionRateLimit: RateLimitConfig = limitConfig(
  { maxAttempts: 20, windowMs: 60 * 1000, lockoutMs: 0 },
  { maxAttempts: 1000, windowMs: 60 * 1000, lockoutMs: 0 },
);

const loginLimiter = new RateLimiter(loginRateLimit);
const sshLimiter = new RateLimiter(sshRateLimit);
const apiLimiter = new RateLimiter(apiRateLimit);
const actionLimiter = new RateLimiter(actionRateLimit);

/**
 * OIDC start and callback, per address. Its own bucket, so a burst of provider
 * attempts can never lock anybody out of the local password login.
 */
export const oidcRateLimit: RateLimitConfig = { maxAttempts: 30, windowMs: 60 * 1000, lockoutMs: 0 };
const oidcLimiter = new RateLimiter(oidcRateLimit);

/** Check and record one OIDC start/callback for this address. */
export function consumeOidcRateLimit(ip: string): RateLimitResult {
  return oidcLimiter.consume(ip);
}

/**
 * Failed logins per account, whatever the address: slows password guessing
 * spread over many addresses (or behind one shared proxy address). No lockout,
 * so nobody can lock a person out of their own account for long.
 */
export const accountLoginRateLimit: RateLimitConfig = limitConfig(
  { maxAttempts: 10, windowMs: 15 * 60 * 1000, lockoutMs: 0 },
  { maxAttempts: 200, windowMs: 15 * 60 * 1000, lockoutMs: 0 },
);
const accountLoginLimiter = new RateLimiter(accountLoginRateLimit);

/** The address limit, plus the per-account one when a username is given. */
export function checkLoginRateLimit(ip: string, username?: string): RateLimitResult {
  const byIp = loginLimiter.check(ip);
  if (!byIp.allowed || !username) return byIp;
  return accountLoginLimiter.check(username.toLowerCase());
}

export function recordLoginAttempt(ip: string, username?: string): void {
  loginLimiter.record(ip);
  if (username) accountLoginLimiter.record(username.toLowerCase());
}

/**
 * Failed sign-ins for one known device (user id + device id), whatever the
 * address. The cookie is proof of an earlier successful sign-in, so this
 * bucket may be used while the address bucket is locked by other people. It
 * does not bypass the account bucket: the account limit always applies, and
 * device failures are also counted there. Device failures are counted on the
 * address bucket only when that bucket was not already locked, so they cannot
 * renew a lockout for the other people behind the address.
 */
export const deviceLoginRateLimit: RateLimitConfig = limitConfig(
  { maxAttempts: 5, windowMs: 15 * 60 * 1000, lockoutMs: 30 * 60 * 1000 },
  { maxAttempts: 100, windowMs: 15 * 60 * 1000, lockoutMs: 30 * 60 * 1000 },
);
const deviceLoginLimiter = new RateLimiter(deviceLoginRateLimit);

function deviceLoginKey(userId: string, deviceId: string): string {
  return `device:${userId}:${deviceId}`;
}

/** Reserve one attempt for a known device; the slot stays until settleDeviceLoginAttempt. */
export function beginDeviceLoginAttempt(userId: string, deviceId: string): RateLimitResult {
  return deviceLoginLimiter.begin(deviceLoginKey(userId, deviceId));
}

export function settleDeviceLoginAttempt(userId: string, deviceId: string, failed: boolean): void {
  deviceLoginLimiter.settle(deviceLoginKey(userId, deviceId), failed);
}

export function checkDeviceLoginRateLimit(userId: string, deviceId: string): RateLimitResult {
  return deviceLoginLimiter.check(deviceLoginKey(userId, deviceId));
}

/** Reserve one attempt on the address bucket. */
export function beginAddressLoginAttempt(ip: string): RateLimitResult {
  return loginLimiter.begin(ip);
}

export function settleAddressLoginAttempt(ip: string, failed: boolean): void {
  loginLimiter.settle(ip, failed);
}

/** Reserve one attempt on the account bucket, whatever the address. */
export function beginAccountLoginAttempt(username: string): RateLimitResult {
  return accountLoginLimiter.begin(username.toLowerCase());
}

export function settleAccountLoginAttempt(username: string, failed: boolean): void {
  accountLoginLimiter.settle(username.toLowerCase(), failed);
}

/**
 * Reserve one login attempt on the address and, when given, the account. The
 * slots stay reserved until settleLoginAttempt, so a burst can never run more
 * password checks than maxAttempts.
 */
export function beginLoginAttempt(ip: string, username?: string): RateLimitResult {
  const byIp = beginAddressLoginAttempt(ip);
  if (!byIp.allowed || !username) return byIp;
  const byAccount = beginAccountLoginAttempt(username);
  if (!byAccount.allowed) {
    settleAddressLoginAttempt(ip, false);
    return byAccount;
  }
  return { ...byIp, remainingAttempts: Math.min(byIp.remainingAttempts, byAccount.remainingAttempts) };
}

/** Settle an attempt reserved by beginLoginAttempt: success releases it, failure counts it. */
export function settleLoginAttempt(ip: string, username: string | undefined, failed: boolean): void {
  settleAddressLoginAttempt(ip, failed);
  if (username) settleAccountLoginAttempt(username, failed);
}

export function checkSSHRateLimit(serverId: string): RateLimitResult {
  return sshLimiter.check(serverId);
}

export function recordSSHAttempt(serverId: string): void {
  sshLimiter.record(serverId);
}

export function checkAPIRateLimit(userId: string): RateLimitResult {
  return apiLimiter.check(userId);
}

export function recordAPIAttempt(userId: string): void {
  apiLimiter.record(userId);
}

/** Rate limit for destructive actions; checks and records in one call. */
export function consumeActionRateLimit(userId: string): RateLimitResult {
  return actionLimiter.consume(userId);
}
