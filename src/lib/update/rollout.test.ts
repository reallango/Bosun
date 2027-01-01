import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const retry = vi.hoisted(() => vi.fn(async () => undefined));
const store = vi.hoisted(() => new Map<string, string>());
const OWN = vi.hoisted(() => 'd'.repeat(64));
const readFailures = vi.hoisted(() => ({ n: 0 }));
const settle = vi.hoisted(() => vi.fn());
const uptime = vi.hoisted(() => ({ sec: 0 }));
const healthState = vi.hoisted(() => ({
  healthy: true,
  leader: true,
  reachable: true,
  commit: 'abcdef1234567890' as string | null,
  settled: 'ready' as 'ready' | 'waiting' | 'unknown',
  backup: 'none' as 'none' | 'running' | 'stopped' | 'unknown',
  containerName: 'bosun',
  schema: 49,
}));

vi.mock('@/lib/widgets/bundled-seed', () => ({ retryDeferredBundledPackages: retry }));
vi.mock('@/lib/widgets/package-hold', () => ({ clearPackageHolds: async () => undefined }));
vi.mock('@/lib/db/migrations', () => ({
  getConfig: async (key: string) => {
    if (key === 'update.rollout' && readFailures.n > 0) { readFailures.n -= 1; throw new Error('no leader yet'); }
    return store.get(key) ?? null;
  },
  setConfig: async (key: string, value: string) => { store.set(key, value); },
  SCHEMA_VERSION: 49,
  getCurrentVersion: async () => healthState.schema,
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    getNodes: async () => [{ id: 'node-a', reachable: healthState.reachable, voter: true }],
    isReady: async () => healthState.leader,
    getStatus: async () => null,
    query: async () => ({ columns: ['value'], values: [[JSON.stringify({ server_id: 's1', container_id: OWN, commit: 'abcdef1234567890', at: 'now' })]] }),
    execute: async () => ({}),
  },
  rowsToObjects: (r: { values?: unknown[][] }) => (r.values ?? []).map(row => ({ value: row[0] })),
}));
vi.mock('@/lib/notifications/store', () => ({ notify: async () => true, resolveByKeyPrefix: async () => 0 }));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async () => undefined,
  AuditActions: new Proxy({}, { get: (_t, prop) => String(prop) }),
}));
vi.mock('@/lib/network/node-host', () => ({
  nodeName: () => 'node-a', detectNodeHost: async () => null, detectNodeHostWithReason: async () => ({ serverId: null, reason: null }), ownContainerIds: () => [OWN],
}));
vi.mock('./self-container', () => ({
  DEFAULT_SELF_HEALTH_SEC: 240,
  SELF_HEALTH_PORT: 3042,
  inspectBosunContainer: async () => { throw new Error('not used'); },
  replaceBosunContainer: async () => { throw new Error('not used'); },
  restoreBosunContainer: async () => 'not used',
  removeBosunBackup: async () => undefined,
  selfContainerSettled: async () => { settle(); return { settled: healthState.settled, backup: healthState.backup, name: healthState.containerName }; },
}));
vi.mock('./registry', () => ({ imageRevision: async () => ({ commit: null, digest: null }) }));

import { finishRolloutOnStart, watchSelfFinish, resetSelfFinishCache, SELF_FINISH_POLL_MS, SELF_SETTLE_POLL_MS, SELF_SETTLE_MAX_SEC } from './rollout';
import { DEFAULT_SELF_HEALTH_SEC } from './self-container';

const runningRollout = (stepStatus: 'restarting' | 'done' = 'restarting', over: Record<string, unknown> = {}) => ({
  id: '1', kind: 'update', target: 'abcdef1', from: null, image: 'ghcr.io/x/bosun:sha-abcdef1',
  started_by: 'alice', started_at: new Date().toISOString(), finished_at: null, status: 'running', backup: null,
  steps: [{ node: 'node-a', self: true, server_id: null, project: null, service: null, as: null, container: null, status: stepStatus, message: null, from: null }],
  ...over,
});

beforeEach(() => {
  retry.mockClear();
  settle.mockClear();
  store.clear();
  readFailures.n = 0;
  resetSelfFinishCache();
  process.env.BOSUN_COMMIT = 'abcdef1234567890';
  healthState.healthy = true;
  healthState.leader = true;
  healthState.reachable = true;
  healthState.commit = 'abcdef1234567890';
  healthState.settled = 'ready';
  healthState.backup = 'none';
  healthState.containerName = 'bosun';
  uptime.sec = 0;
  vi.spyOn(process, 'uptime').mockImplementation(() => uptime.sec);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    status: healthState.healthy ? 'ok' : 'error',
    version: { commit: healthState.commit },
  }), { status: healthState.healthy ? 200 : 503 })));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a finished rollout retries the deferred bundled packages', () => {
  it('closes the record and retries when the last node comes back on the target', async () => {
    store.set('update.rollout', JSON.stringify(runningRollout()));
    await finishRolloutOnStart();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get('update.rollout')!)).toMatchObject({ status: 'done' });
  });

  it('does nothing while a rollout is still moving other nodes', async () => {
    store.set('update.rollout', JSON.stringify(runningRollout('done')));
    await finishRolloutOnStart();
    expect(retry).not.toHaveBeenCalled();
  });

  it('does not ask a widget to retag stacks', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/update/rollout.ts'), 'utf8');
    expect(src).not.toMatch(/stacks\.retag|stack_retag|runWidgetAction|stackManager/);
  });

  it('does nothing when there is no rollout', async () => {
    await finishRolloutOnStart();
    expect(retry).not.toHaveBeenCalled();
  });

  it('records a failed self update when the old container was put back', async () => {
    store.set('update.rollout', JSON.stringify(runningRollout()));
    process.env.BOSUN_COMMIT = '9999999999999999999999999999999999999999';
    await finishRolloutOnStart();
    expect(retry).not.toHaveBeenCalled();
    expect(JSON.parse(store.get('update.rollout')!)).toMatchObject({
      status: 'failed',
      steps: [expect.objectContaining({ status: 'failed', message: expect.stringContaining('previous image was restored') })],
    });
  });
});

describe('closing this node\'s own step as soon as it is really healthy', () => {
  it('needs every condition the host script accepts, plus a leader and cluster membership', async () => {
    const { selfFinishReady } = await import('./rollout');
    const ok = { healthy: true, commit: 'abcdef1234', leader: true, reachable: true, settled: 'ready' as const };
    expect(selfFinishReady(ok, 'abcdef1234')).toBe(true);
    for (const bad of [
      { ...ok, healthy: false }, { ...ok, leader: false }, { ...ok, reachable: false },
      { ...ok, commit: null }, { ...ok, commit: 'ffffff9999' },
      { ...ok, settled: 'waiting' as const }, { ...ok, settled: 'unknown' as const },
    ]) expect(selfFinishReady(bad, 'abcdef1234')).toBe(false);
    // The 60 s fallback keeps today's behaviour when the host cannot be read at all.
    expect(selfFinishReady({ ...ok, settled: 'unknown' }, 'abcdef1234', { allowUnknownSettled: true })).toBe(true);
  });

  it('closes at once when healthy, on the target, with a leader and reachable', async () => {
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'healthy-now' })));
    expect(await watchSelfFinish({ windowMs: 60_000 })).toBe('done');
    expect(retry).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get('update.rollout')!)).toMatchObject({
      status: 'done', steps: [expect.objectContaining({ status: 'done' })],
    });
  });

  it('waits while its own /api/health is not healthy, and closes as soon as it is', async () => {
    vi.useFakeTimers();
    healthState.healthy = false;
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'late-health' })));
    const done = watchSelfFinish({ windowMs: 30_000, intervalMs: SELF_FINISH_POLL_MS });
    await vi.advanceTimersByTimeAsync(SELF_FINISH_POLL_MS);
    expect(retry).not.toHaveBeenCalled();
    healthState.healthy = true;
    await vi.advanceTimersByTimeAsync(SELF_FINISH_POLL_MS);
    await expect(done).resolves.toBe('done');
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('does not close without a database leader, nor while the cluster cannot see this node', async () => {
    vi.useFakeTimers();
    for (const breakIt of [() => { healthState.leader = false; }, () => { healthState.reachable = false; }]) {
      retry.mockClear();
      healthState.leader = true;
      healthState.reachable = true;
      breakIt();
      store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: `never-${Date.now()}` })));
      const done = watchSelfFinish({ windowMs: 10_000, intervalMs: SELF_FINISH_POLL_MS, slowIntervalMs: SELF_FINISH_POLL_MS });
      await vi.advanceTimersByTimeAsync(12_000);
      expect(retry).not.toHaveBeenCalled();
      expect(JSON.parse(store.get('update.rollout')!).status).toBe('running');
      // It kept polling past the fast window; once the condition is back it closes.
      healthState.leader = true;
      healthState.reachable = true;
      await vi.advanceTimersByTimeAsync(SELF_FINISH_POLL_MS);
      await expect(done).resolves.toBe('done');
    }
  });

  it('runs finish() once when the fast watcher and the 60 s tick race', async () => {
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'race' })));
    const [watched, ticked] = await Promise.all([watchSelfFinish(), finishRolloutOnStart()]);
    expect(watched).toBe('done');
    expect(ticked).toBe('done');
    expect(retry).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the restarting step belongs to another node', async () => {
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', {
      id: 'other-node',
      steps: [{ node: 'node-b', self: false, server_id: null, project: null, service: null, as: null, container: null, status: 'restarting', message: null, from: null }],
    })));
    expect(await watchSelfFinish({ windowMs: 0, noneGraceMs: 0 })).toBe('none');
    expect(retry).not.toHaveBeenCalled();
  });
});

describe('the host script has to be finished, not just the new Bosun healthy', () => {
  it('does not close while the -bosun-prev backup is still there, and closes when it is gone', async () => {
    vi.useFakeTimers();
    healthState.settled = 'waiting';
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'backup-present' })));
    const done = watchSelfFinish({ windowMs: 30_000, intervalMs: SELF_FINISH_POLL_MS });
    await vi.advanceTimersByTimeAsync(SELF_FINISH_POLL_MS * 2);
    expect(retry).not.toHaveBeenCalled();
    expect(JSON.parse(store.get('update.rollout')!).status).toBe('running');
    healthState.settled = 'ready';
    await vi.advanceTimersByTimeAsync(SELF_SETTLE_POLL_MS);
    await expect(done).resolves.toBe('done');
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('never closes early when SSH cannot tell, but the 60 s fallback still does as before', async () => {
    vi.useFakeTimers();
    healthState.settled = 'unknown';
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'unknown-host' })));
    const done = watchSelfFinish({ windowMs: 30_000, intervalMs: SELF_FINISH_POLL_MS, noneGraceMs: 0 });
    await vi.advanceTimersByTimeAsync(SELF_FINISH_POLL_MS * 2);
    expect(retry).not.toHaveBeenCalled();
    expect(JSON.parse(store.get('update.rollout')!).status).toBe('running');
    await expect(finishRolloutOnStart()).resolves.toBe('done');
    await vi.advanceTimersByTimeAsync(SELF_FINISH_POLL_MS);
    await expect(done).resolves.toBe('none');
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('keeps checking slowly after the fast window and closes a late healthy node long before 30 minutes', async () => {
    vi.useFakeTimers();
    healthState.healthy = false;
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'late-after-window' })));
    const done = watchSelfFinish({ windowMs: 3_000, intervalMs: 1_000, slowIntervalMs: 2_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(retry).not.toHaveBeenCalled();
    healthState.healthy = true;
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(done).resolves.toBe('done');
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('treats a rollout read error as waiting and keeps polling', async () => {
    vi.useFakeTimers();
    readFailures.n = 2;
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'db-errors' })));
    const done = watchSelfFinish({ windowMs: 10_000, intervalMs: 1_000, noneGraceMs: 0 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(retry).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(done).resolves.toBe('done');
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('does not close at the 60 s fallback while a backup is known to exist', async () => {
    healthState.settled = 'waiting';
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'fallback-waits' })));
    await expect(finishRolloutOnStart()).resolves.toBe('waiting');
    expect(retry).not.toHaveBeenCalled();
    expect(JSON.parse(store.get('update.rollout')!).status).toBe('running');
  });
});

describe('a restore the host script refused', () => {
  it('reports why when the database is newer than the previous build, instead of waiting for a rollback', async () => {
    healthState.healthy = false;
    healthState.settled = 'waiting';
    healthState.backup = 'stopped';
    healthState.schema = 49;
    uptime.sec = SELF_SETTLE_MAX_SEC;
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'refused', from: '1234567890abcdef', from_schema: 48 })));

    await expect(finishRolloutOnStart()).resolves.toBe('failed');
    const saved = JSON.parse(store.get('update.rollout')!);
    expect(saved.status).toBe('failed');
    expect(saved.steps[0].message).toContain('schema version 49');
    expect(saved.steps[0].message).toContain('only supports 48');
    expect(saved.steps[0].message).toContain('restore a database export');
    expect(retry).not.toHaveBeenCalled();
  });

  it('still waits when the database did not move past the previous build', async () => {
    healthState.healthy = false;
    healthState.settled = 'waiting';
    healthState.backup = 'stopped';
    healthState.schema = 48;
    uptime.sec = SELF_SETTLE_MAX_SEC;
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'unchanged', from: '1234567890abcdef', from_schema: 48 })));

    await expect(finishRolloutOnStart()).resolves.toBe('waiting');
    expect(JSON.parse(store.get('update.rollout')!).status).toBe('running');
  });
});

describe('a backup left behind after the script can no longer be running', () => {
  it('waits before the bound, closes as done after it, and warns once naming the backup', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    healthState.settled = 'waiting';
    healthState.backup = 'stopped';
    healthState.containerName = 'bosun';
    healthState.schema = 49;
    uptime.sec = SELF_SETTLE_MAX_SEC - 1;
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'left-behind' })));

    await expect(finishRolloutOnStart()).resolves.toBe('waiting');
    expect(retry).not.toHaveBeenCalled();
    expect(JSON.parse(store.get('update.rollout')!).status).toBe('running');

    uptime.sec = SELF_SETTLE_MAX_SEC;
    await expect(finishRolloutOnStart()).resolves.toBe('done');
    expect(retry).toHaveBeenCalledTimes(1);
    const left = () => warn.mock.calls.filter(c => String(c[0]).includes('left behind'));
    expect(left()).toHaveLength(1);
    expect(String(left()[0][0])).toContain('bosun-bosun-prev');

    await expect(finishRolloutOnStart()).resolves.toBe('none');
    expect(left()).toHaveLength(1);
  });

  it('never closes while the backup is running', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    healthState.settled = 'waiting';
    healthState.backup = 'running';
    uptime.sec = SELF_SETTLE_MAX_SEC * 10;
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'backup-running' })));
    void watchSelfFinish({ windowMs: 1_000, intervalMs: 1_000, slowIntervalMs: 1_000, noneGraceMs: 0 });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(retry).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(JSON.parse(store.get('update.rollout')!).status).toBe('running');
  });

  it('uses a bound larger than the script can still be working', () => {
    expect(SELF_SETTLE_MAX_SEC).toBeGreaterThan(DEFAULT_SELF_HEALTH_SEC + 10 * 2);
  });

  it('closes on the slow watch without a restart once the bound passes', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    healthState.settled = 'waiting';
    healthState.backup = 'stopped';
    uptime.sec = SELF_SETTLE_MAX_SEC - 1;
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'left-behind-slow' })));
    const done = watchSelfFinish({ windowMs: 1_000, intervalMs: 1_000, slowIntervalMs: 2_000, noneGraceMs: 0 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(retry).not.toHaveBeenCalled();

    uptime.sec = SELF_SETTLE_MAX_SEC;
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(done).resolves.toBe('done');
    expect(retry).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.filter(c => String(c[0]).includes('left behind'))).toHaveLength(1);
  });
});
