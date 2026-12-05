import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { HostAgent, unknownPlatformError, unknownPlatformStatement } = require('../../../poller');

describe('poller unknown platforms', () => {
  it('has no error for an installed platform and a clear one for an unknown id', () => {
    expect(unknownPlatformError('linux')).toBeNull();
    expect(unknownPlatformError(null)).toBeNull();
    expect(unknownPlatformError('freebsd')).toBe('Unknown platform "freebsd": install its OS package');
  });

  it('builds the status update that records the error instead of connecting', () => {
    expect(unknownPlatformStatement('s1', 'freebsd')).toEqual({
      sql: 'UPDATE servers SET is_online = 0, last_error = ? WHERE id = ?',
      params: ['Unknown platform "freebsd": install its OS package', 's1'],
    });
  });

  it('marks the host offline and keeps the id without throwing', async () => {
    const agent = new HostAgent({ id: 's1', name: 'bsd', hostname: 'bsd.test', platform: 'freebsd', poll_interval_sec: 30 });
    expect(agent.platform).toBe('freebsd');
    expect(agent.intervalMs).toBe(30000);

    await agent.poll();

    expect(agent.lastError).toBe('Unknown platform "freebsd": install its OS package');
    expect(agent.nextDue).toBeGreaterThan(Date.now());
    agent.close();
  });

  it('falls back to 15 seconds when the unknown platform has no interval of its own', () => {
    const agent = new HostAgent({ id: 's2', name: 'bsd2', hostname: 'bsd2.test', platform: 'freebsd' });
    expect(agent.intervalMs).toBe(15000);
    agent.close();
  });
});
