import { describe, it, expect } from 'vitest';
import { RateLimiter, IN_PROGRESS_RETRY_MS } from './rate-limiter';

const MIN = 60 * 1000;

function limiter(cfg = { maxAttempts: 5, windowMs: 15 * MIN, lockoutMs: 30 * MIN }) {
  let t = 1_000_000;
  const rl = new RateLimiter(cfg, () => t);
  return { rl, advance: (ms: number) => { t += ms; } };
}

describe('RateLimiter', () => {
  it('allows up to maxAttempts inside the window', () => {
    const { rl } = limiter();
    for (let i = 0; i < 5; i++) {
      expect(rl.check('ip').allowed).toBe(true);
      rl.record('ip');
    }
    expect(rl.check('ip').allowed).toBe(false);
  });

  it('keeps a lockout for its full duration after attempts age out of the window', () => {
    const { rl, advance } = limiter();
    for (let i = 0; i < 5; i++) rl.record('ip');
    expect(rl.check('ip').allowed).toBe(false); // locks out for 30 min

    advance(16 * MIN); // attempts have aged out of the 15 min window
    rl.cleanup();
    expect(rl.check('ip').allowed).toBe(false);

    advance(13 * MIN); // 29 min into the lockout
    expect(rl.check('ip').allowed).toBe(false);

    advance(2 * MIN); // lockout over
    expect(rl.check('ip').allowed).toBe(true);
  });

  it('forgets idle keys once nothing is locked', () => {
    const { rl, advance } = limiter();
    rl.record('a');
    advance(16 * MIN);
    rl.cleanup();
    expect(rl.size()).toBe(0);
  });

  it('without lockout refuses only until the oldest attempt ages out', () => {
    const { rl, advance } = limiter({ maxAttempts: 2, windowMs: MIN, lockoutMs: 0 });
    expect(rl.consume('u').allowed).toBe(true);
    advance(10_000);
    expect(rl.consume('u').allowed).toBe(true);
    const refused = rl.consume('u');
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterMs).toBe(50_000);
    advance(50_001);
    expect(rl.consume('u').allowed).toBe(true);
  });
});

describe('RateLimiter.begin/settle', () => {
  it('reserves a slot for every in-progress attempt and refuses the rest with a short retry, without locking out', () => {
    const { rl } = limiter();
    for (let i = 0; i < 5; i++) expect(rl.begin('ip').allowed).toBe(true);

    const refused = rl.begin('ip');
    expect(refused.allowed).toBe(false);
    expect(refused.inProgress).toBe(true);
    expect(refused.retryAfterMs).toBe(IN_PROGRESS_RETRY_MS);
    expect(refused.lockedUntil).toBeUndefined();

    for (let i = 0; i < 5; i++) rl.settle('ip', false);
    expect(rl.begin('ip').allowed).toBe(true);
  });

  it('counts failed attempts only on settle, and locks out when real failures reach maxAttempts', () => {
    const { rl } = limiter();
    for (let i = 0; i < 4; i++) {
      expect(rl.begin('ip').allowed).toBe(true);
      rl.settle('ip', true);
    }
    expect(rl.begin('ip').allowed).toBe(true);
    rl.settle('ip', true);

    const locked = rl.check('ip');
    expect(locked.allowed).toBe(false);
    expect(locked.lockedUntil).toBeDefined();
    expect(locked.retryAfterMs).toBe(30 * MIN);
  });

  it('never lets failures plus in-progress attempts exceed maxAttempts', () => {
    const { rl } = limiter();
    rl.begin('ip');
    rl.settle('ip', true);
    rl.begin('ip');
    rl.settle('ip', true);
    for (let i = 0; i < 3; i++) expect(rl.begin('ip').allowed).toBe(true);

    const refused = rl.begin('ip');
    expect(refused.allowed).toBe(false);
    expect(refused.inProgress).toBe(true);
  });

  it('keeps an in-progress attempt through cleanup and releases it exactly once', () => {
    const { rl, advance } = limiter();
    expect(rl.begin('ip').allowed).toBe(true);
    advance(16 * MIN);
    rl.cleanup();
    expect(rl.size()).toBe(1);

    rl.settle('ip', false);
    expect(rl.size()).toBe(0);
    rl.settle('ip', false); // a second settle must not go negative or bring the entry back
    expect(rl.begin('ip').allowed).toBe(true);
  });

  it('keeps a per-account style limiter working with ten attempts in progress', () => {
    const { rl } = limiter({ maxAttempts: 10, windowMs: 15 * MIN, lockoutMs: 0 });
    for (let i = 0; i < 10; i++) expect(rl.begin('alice').allowed).toBe(true);

    const refused = rl.begin('alice');
    expect(refused.allowed).toBe(false);
    expect(refused.inProgress).toBe(true);

    for (let i = 0; i < 10; i++) rl.settle('alice', true);
    const exhausted = rl.begin('alice');
    expect(exhausted.allowed).toBe(false);
    expect(exhausted.inProgress).toBeUndefined();
    expect(exhausted.retryAfterMs).toBe(15 * MIN);
  });
});
