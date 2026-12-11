import { describe, it, expect } from 'vitest';
import { buildPollStatements, retentionStatements, metricStatements, likeFor, mergeDefinitions, cleanupConfig, cleanupStatements } from './store';

const cfg = { rawHours: 48, rollup5mDays: 30, rollup1hDays: 400 };
const NOW = 1_700_000_000_000;

describe('metric statements', () => {
  it('writes a raw sample and both rollups per number and skips non-numbers', () => {
    const s = metricStatements('srv', { 'a.b': 1.5, 'c.d': NaN, 'e.f': 'x' as unknown as number }, NOW);
    expect(s).toHaveLength(3);
    expect(s[0].params).toEqual(['srv', 'a.b', 1_700_000_000, 1.5]);
  });
});

describe('retention', () => {
  it('uses the global settings when no widget names a metric', () => {
    const s = retentionStatements(cfg, NOW, []);
    expect(s).toHaveLength(3);
    expect(s[0].sql).not.toMatch(/LIKE/);
  });

  it('keeps the metrics a widget names for its own time and leaves them out of the global cleanup', () => {
    const defs = [{ pattern: 'cpu.usage', raw_hours: 2000, rollup_5m_days: null, rollup_1h_days: 900 }];
    const s = retentionStatements(cfg, NOW, defs);
    expect(s).toHaveLength(6);
    expect(s[0].sql).toMatch(/NOT \(metric LIKE \?/);
    expect(s[0].params[1]).toBe('cpu.usage');
    // Own horizons: 2000 h raw, global 30 days for the 5 minute rollup (none given), 900 days for the hourly one.
    expect(s[3].params[0]).toBe(1_700_000_000 - 2000 * 3600);
    expect(s[4].params[0]).toBe(1_700_000_000 - 30 * 86400);
    expect(s[5].params[0]).toBe(1_700_000_000 - 900 * 86400);
  });

  it('keeps the longest retention when several widgets name the same metric', () => {
    const m = mergeDefinitions([
      { pattern: 'cpu.usage', raw_hours: 100, rollup_5m_days: 10, rollup_1h_days: null },
      { pattern: 'cpu.usage', raw_hours: 500, rollup_5m_days: 5, rollup_1h_days: 1000 },
    ], cfg);
    expect(m).toEqual([{ pattern: 'cpu.usage', rawHours: 500, rollup5mDays: 10, rollup1hDays: 1000 }]);
  });

  it('turns metric names into LIKE patterns', () => {
    expect(likeFor('gpu*.vram_mb')).toBe('gpu%.vram!_mb');
  });
});

describe('cleanup of the audit log, notifications and sessions', () => {
  it('uses the cleanup.* settings, falls back to the defaults, and 0 turns a table off', () => {
    expect(cleanupConfig([])).toEqual({ auditDays: 90, notificationDays: 30, sessionDays: 7 });
    const cfg = cleanupConfig([
      { key: 'cleanup.audit_log_days', value: '0' },
      { key: 'cleanup.notification_days', value: '14' },
      { key: 'cleanup.session_days', value: 'soon' },
      { key: 'metrics.raw_retention_hours', value: '1' },
    ]);
    expect(cfg).toEqual({ auditDays: 0, notificationDays: 14, sessionDays: 7 });
    const s = cleanupStatements(cfg);
    expect(s.map(x => x.sql.split(' WHERE')[0])).toEqual(['DELETE FROM notifications', 'DELETE FROM sessions', 'DELETE FROM permission_grants', "UPDATE access_requests SET status = 'expired'", 'UPDATE notifications SET is_read = 1, is_dismissed = 1', 'DELETE FROM access_requests']);
    expect(s[0].params).toEqual(['-14 days']);
    expect(s[1].sql).toContain('expires_at');
  });
});
describe('platform switch on the first poll', () => {
  const snap = { sections: { system: { id: 'freebsd', version: '15.1' } }, metrics: {} };
  const platformStmt = (opts?: { switchPlatform?: string | null }) =>
    buildPollStatements('srv', snap, NOW, undefined, opts).filter((x: { sql: string }) => /SET platform/.test(x.sql));

  it('moves a host still on the default platform to the package the system section names, before the OS fields are written', () => {
    const all = buildPollStatements('srv', snap, NOW, undefined, { switchPlatform: 'freebsd' });
    const i = all.findIndex((x: { sql: string }) => /SET platform/.test(x.sql));
    const j = all.findIndex((x: { sql: string }) => /os_type = \?/.test(x.sql));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(j);
    // Existing Unraid hosts are `linux` with an os_type already set, so the rule must not require os_type IS NULL.
    expect(all[i].sql).not.toMatch(/os_type IS NULL/);
    expect(all[i].sql).toMatch(/COALESCE\(platform, 'linux'\) = 'linux'/);
    expect(all[i].params).toEqual(['freebsd', 'srv']);
  });

  it('writes nothing about the platform when no other package is named', () => {
    expect(platformStmt()).toEqual([]);
    expect(platformStmt({ switchPlatform: null })).toEqual([]);
  });

  it('never moves a host to the default linux package', () => {
    expect(platformStmt({ switchPlatform: 'linux' })).toEqual([]);
  });
});
