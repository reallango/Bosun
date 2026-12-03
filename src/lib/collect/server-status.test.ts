import { describe, expect, it } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const status = require('./server-status.js') as {
  OFFLINE_GRACE_MS: number;
  offlineNotice: (o: any) => any;
  onlineNotice: (o: any) => any;
};

const NOW = Date.parse('2026-12-03T12:00:00.000Z');

describe('server offline notices', () => {
  it('waits for the two-minute grace period', () => {
    const offlineSince = NOW - status.OFFLINE_GRACE_MS + 1000;
    expect(status.offlineNotice({ serverId: 's1', serverName: 'web-1', offlineSince, notified: false, now: NOW })).toBeNull();
  });

  it('raises one notice per outage once the grace period has passed', () => {
    const offlineSince = NOW - status.OFFLINE_GRACE_MS;
    const notice = status.offlineNotice({ serverId: 's1', serverName: 'web-1', offlineSince, notified: false, now: NOW });
    expect(notice).toMatchObject({
      kind: 'server_offline', severity: 'critical', audience: 'admin', serverId: 's1', link: '/servers/s1',
    });
    expect(notice.dedupeKey).toBe(`server-offline:s1:${offlineSince}`);
    expect(notice.title).toContain('web-1');
    expect(status.offlineNotice({ serverId: 's1', serverName: 'web-1', offlineSince, notified: true, now: NOW })).toBeNull();
  });

  it('uses a new dedupe key for the next outage', () => {
    const first = status.offlineNotice({ serverId: 's1', serverName: 'web-1', offlineSince: NOW - 600_000, notified: false, now: NOW });
    const second = status.offlineNotice({ serverId: 's1', serverName: 'web-1', offlineSince: NOW - 300_000, notified: false, now: NOW });
    expect(first.dedupeKey).not.toBe(second.dedupeKey);
  });

  it('raises a back-online notice only when an offline notice went out', () => {
    expect(status.onlineNotice({ serverId: 's1', serverName: 'web-1', notified: false, now: NOW })).toBeNull();
    const notice = status.onlineNotice({ serverId: 's1', serverName: 'web-1', offlineSince: NOW - 600_000, notified: true, now: NOW });
    expect(notice).toMatchObject({ kind: 'server_online', severity: 'success', audience: 'admin', link: '/servers/s1' });
    expect(notice.dedupeKey).toBe(`server-online:s1:${NOW - 600_000}`);
    expect(status.onlineNotice({ serverId: 's1', serverName: 'web-1', offlineSince: NOW - 600_000, notified: true, now: NOW + 5000 }).dedupeKey)
      .toBe(`server-online:s1:${NOW - 600_000}`);
  });
});
