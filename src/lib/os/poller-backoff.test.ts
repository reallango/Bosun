import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { HostAgent, backoffMs, parseLastSeen } = require('../../../poller');

const MIN = 60_000;
const row = (over: Record<string, unknown> = {}) => ({
  id: 'h1', name: 'Host', hostname: 'h.test', platform: 'linux', poll_enabled: 1, poll_interval_sec: 15, is_online: 1, ...over,
});

describe('backoffMs', () => {
  const now = 10_000_000_000;

  it('doubles per failure up to 5 minutes for a host that has not been online recently', () => {
    const seq = [1, 2, 3, 4, 5, 6, 7].map(n => backoffMs(15_000, n, null, now) / 1000);
    expect(seq).toEqual([30, 60, 120, 240, 300, 300, 300]);
    expect(backoffMs(15_000, 3, now - 31 * MIN, now) / 1000).toBe(120);
    expect(backoffMs(15_000, 5, now - 31 * MIN, now) / 1000).toBe(300);
  });

  it('caps at one minute while the last successful poll is recent', () => {
    const seq = [1, 2, 3, 4, 5, 6, 7].map(n => backoffMs(15_000, n, now - 2 * MIN, now) / 1000);
    expect(seq).toEqual([30, 60, 60, 60, 60, 60, 60]);
    expect(backoffMs(15_000, 6, now - 30 * MIN, now) / 1000).toBe(60);   // the window is inclusive
  });

  it('never retries faster than the host is normally polled', () => {
    expect(backoffMs(120_000, 1, now - MIN, now) / 1000).toBe(120);       // interval 2 minutes: 2 x 120 s capped at the interval
    expect(backoffMs(600_000, 1, now - MIN, now) / 1000).toBe(300);       // and never above the 5 minute ceiling
  });
});

describe('HostAgent failure scheduling', () => {
  const failing = (agent: { ensureConnected: () => Promise<unknown> }) => {
    agent.ensureConnected = async () => { throw new Error('Timed out while waiting for handshake'); };
  };

  it('retries a recently online host within a minute, however many times it fails', async () => {
    const agent = new HostAgent(row());
    failing(agent);
    agent.lastOkAt = Date.now() - 5_000;
    for (let i = 0; i < 6; i += 1) {
      const before = Date.now();
      await agent.poll();
      expect(agent.nextDue - before).toBeLessThanOrEqual(60_000 + 50);
    }
    expect(agent.failures).toBe(6);
    expect(agent.lastError).toMatch(/handshake/);
    agent.close();
  });

  it('backs a host that never answered off towards 5 minutes', async () => {
    const agent = new HostAgent(row());
    failing(agent);
    let last = 0;
    for (let i = 0; i < 5; i += 1) {
      const before = Date.now();
      await agent.poll();
      last = agent.nextDue - before;
    }
    expect(last).toBeGreaterThan(200_000);
    expect(last).toBeLessThanOrEqual(300_000 + 50);
    agent.close();
  });

  it('starts without a last-success time and keeps the host marked offline after two failures only', async () => {
    const agent = new HostAgent(row());
    expect(agent.lastOkAt).toBeNull();
    failing(agent);
    await agent.poll();
    expect(agent.offlineSince).toBeNull();
    await agent.poll();
    expect(agent.offlineSince).not.toBeNull();
    agent.close();
  });
});

describe('the 30-minute window survives a poller restart (seeded from servers.last_seen)', () => {
  const sqlite = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');   // CURRENT_TIMESTAMP form
  const failing = (agent: { ensureConnected: () => Promise<unknown> }) => {
    agent.ensureConnected = async () => { throw new Error('Connection timed out'); };
  };

  it('reads SQLite and ISO timestamps as UTC, and ignores empty or unreadable values', () => {
    const now = Date.parse('2026-12-06T05:00:00Z');
    expect(parseLastSeen('2026-12-06 04:30:00', now)).toBe(Date.parse('2026-12-06T04:30:00Z'));
    expect(parseLastSeen('2026-12-06T04:30:00Z', now)).toBe(Date.parse('2026-12-06T04:30:00Z'));
    expect(parseLastSeen('2026-12-06T06:30:00+02:00', now)).toBe(Date.parse('2026-12-06T04:30:00Z'));
    expect(parseLastSeen('2026-12-06 09:00:00', now)).toBe(now);      // clock skew: never in the future
    for (const bad of [null, undefined, '', '  ', 'never', 12345]) expect(parseLastSeen(bad as never, now)).toBeNull();
  });

  it('a new agent for a host seen 10 minutes ago retries within a minute after a restart', async () => {
    const agent = new HostAgent(row({ last_seen: sqlite(Date.now() - 10 * MIN) }));
    expect(agent.lastOkAt).toBeGreaterThan(Date.now() - 11 * MIN);
    failing(agent);
    for (let i = 0; i < 6; i += 1) {
      const before = Date.now();
      await agent.poll();
      expect(agent.nextDue - before).toBeLessThanOrEqual(60_000 + 50);
    }
    agent.close();
  });

  it('a host last seen over 30 minutes ago, or never, keeps the 5 minute cap', async () => {
    for (const lastSeen of [sqlite(Date.now() - 45 * MIN), null]) {
      const agent = new HostAgent(row({ last_seen: lastSeen, is_online: 0 }));
      failing(agent);
      let last = 0;
      for (let i = 0; i < 5; i += 1) {
        const before = Date.now();
        await agent.poll();
        last = agent.nextDue - before;
      }
      expect(last).toBeGreaterThan(200_000);
      agent.close();
    }
  });
});
