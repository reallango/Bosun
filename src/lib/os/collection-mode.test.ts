import { createRequire } from 'module';
import { afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { HostAgent, parseCollectionMode, getCollectionMode, setCollectionMode } = require('../../../poller');

const row = (over: Record<string, unknown> = {}) => ({
  id: 'h1', name: 'Host', hostname: 'h.test', platform: 'linux', poll_enabled: 1, poll_interval_sec: 30, is_online: 1, ...over,
});

const legacySnap = () => ({
  sections: { cpu_memory: { cpu: { usagePercent: 10 } } },
  metrics: { 'cpu.usage': 10 },
  state: { marker: 'legacy' },
});

afterEach(() => setCollectionMode('legacy'));

describe('collection mode flag', () => {
  it('defaults to legacy for a missing or empty value', () => {
    expect(parseCollectionMode(null)).toEqual({ mode: 'legacy', unknown: false, value: null });
    expect(parseCollectionMode(undefined)).toEqual({ mode: 'legacy', unknown: false, value: null });
    expect(parseCollectionMode('  ')).toEqual({ mode: 'legacy', unknown: false, value: null });
  });

  it('accepts the three values', () => {
    for (const mode of ['legacy', 'shadow', 'package']) {
      expect(parseCollectionMode(mode)).toEqual({ mode, unknown: false, value: mode });
    }
  });

  it('treats an unknown value as legacy and marks it for one warning', () => {
    expect(parseCollectionMode('pkg')).toEqual({ mode: 'legacy', unknown: true, value: 'pkg' });
    expect(setCollectionMode('pkg')).toBe('legacy');
    expect(getCollectionMode()).toBe('legacy');
  });
});

describe('shadow path failures never touch the legacy result', () => {
  it('returns the legacy snapshot when buildInvocation throws', async () => {
    const agent = new HostAgent(row());
    const legacy = legacySnap();
    const adapter = { collector: { buildInvocation: () => { throw new Error('boom'); } } };
    const out = await agent.runShadow(adapter, ['stat'], legacy);
    expect(out).toBe(legacy);
    expect(agent.shadowPolls).toBe(1);
    expect(agent.lastShadowError).toContain('boom');
    agent.close();
  });

  it('returns the legacy snapshot when the package path prints nothing', async () => {
    const agent = new HostAgent(row());
    agent.execOn = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, durationMs: 5 }));
    const legacy = legacySnap();
    const adapter = { collector: {
      buildInvocation: () => ({ command: 'collect' }),
      splitSections: () => ({}),
      buildSnapshot: () => { throw new Error('must not be called'); },
    } };
    const out = await agent.runShadow(adapter, ['stat'], legacy);
    expect(out).toBe(legacy);
    expect(agent.lastShadowError).toMatch(/no output from shadow collector/);
    agent.close();
  });

  it('returns the legacy snapshot when the package path times out', async () => {
    const agent = new HostAgent(row());
    agent.execOn = vi.fn(async () => ({ stdout: '', stderr: '', exitCode: null, timedOut: true, durationMs: 45000 }));
    const legacy = legacySnap();
    const adapter = { collector: { buildInvocation: () => ({ command: 'collect' }) } };
    const out = await agent.runShadow(adapter, ['stat'], legacy);
    expect(out).toBe(legacy);
    expect(agent.lastShadowError).toMatch(/timed out/);
    agent.close();
  });

  it('counts differences and keeps its own state on success', async () => {
    const agent = new HostAgent(row());
    const seen: unknown[] = [];
    agent.execOn = vi.fn(async () => ({ stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, durationMs: 5 }));
    const adapter = { collector: {
      buildInvocation: () => ({ command: 'collect' }),
      splitSections: () => ({ stat: 'x' }),
      buildSnapshot: (_raw: unknown, prev: unknown) => {
        seen.push(prev);
        return { sections: { cpu_memory: { cpu: { usagePercent: 40 } } }, metrics: { 'cpu.usage': 40 }, state: { marker: 'package' } };
      },
    } };
    const legacy = legacySnap();
    const out = await agent.runShadow(adapter, ['stat'], legacy);
    expect(out).toBe(legacy);
    expect(seen).toEqual([null]);
    expect(agent.shadowState).toEqual({ marker: 'package' });
    expect(agent.shadowDiffs).toBe(2);
    expect(agent.lastShadowDiff).toMatchObject({ count: 2 });
    expect(agent.shadowPolls).toBe(1);
    agent.close();
  });
});

describe('shadow counters in the host status', () => {
  it('appears only while the mode is shadow', () => {
    const agent = new HostAgent(row());
    agent.shadowPolls = 4;
    agent.shadowDiffs = 2;
    expect(agent.status().shadowPolls).toBeUndefined();

    setCollectionMode('shadow');
    expect(agent.status()).toMatchObject({ shadowPolls: 4, shadowDiffs: 2, lastShadowDiff: null });
    agent.close();
  });
});

describe('connection settings change', () => {
  it('drops the tier schedule with the cached state so the slow tier runs again', () => {
    const agent = new HostAgent(row({ ssh_user: 'tadmin', ssh_key_id: 'k1' }));
    agent.tierLast = { fast: 1, medium: 2, slow: 3 };
    agent.state = { sys: 'cached' };
    agent.shadowState = { sys: 'cached' };
    agent.update(row({ ssh_user: 'bosun-svc', ssh_key_id: 'k2' }));
    expect(agent.state).toBeNull();
    expect(agent.shadowState).toBeNull();
    expect(agent.tierLast).toEqual({});
    // every tier is due on the next poll, so the slow tier (system) is part of it
    expect(agent.dueProbes(Date.now(), false)).toContain('system');
  });

  it('keeps the schedule when nothing about the connection changed', () => {
    const agent = new HostAgent(row());
    agent.tierLast = { slow: 3 };
    agent.update(row({ name: 'Renamed' }));
    expect(agent.tierLast).toEqual({ slow: 3 });
  });
});
