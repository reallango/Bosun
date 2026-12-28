import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const retry = vi.hoisted(() => vi.fn(async () => undefined));
const store = vi.hoisted(() => new Map<string, string>());
const healthState = vi.hoisted(() => ({
  healthy: true,
  leader: true,
  reachable: true,
  commit: 'abcdef1234567890' as string | null,
}));

vi.mock('@/lib/widgets/bundled-seed', () => ({ retryDeferredBundledPackages: retry }));
vi.mock('@/lib/widgets/package-hold', () => ({ clearPackageHolds: async () => undefined }));
vi.mock('@/lib/db/migrations', () => ({
  getConfig: async (key: string) => store.get(key) ?? null,
  setConfig: async (key: string, value: string) => { store.set(key, value); },
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    getNodes: async () => [{ id: 'node-a', reachable: healthState.reachable, voter: true }],
    isReady: async () => healthState.leader,
    getStatus: async () => null,
    query: async () => ({ columns: [], values: [] }), execute: async () => ({}),
  },
  rowsToObjects: () => [],
}));
vi.mock('@/lib/notifications/store', () => ({ notify: async () => true, resolveByKeyPrefix: async () => 0 }));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async () => undefined,
  AuditActions: new Proxy({}, { get: (_t, prop) => String(prop) }),
}));
vi.mock('@/lib/network/node-host', () => ({
  nodeName: () => 'node-a', detectNodeHost: async () => null, detectNodeHostWithReason: async () => ({ serverId: null, reason: null }), ownContainerIds: () => [],
}));
vi.mock('./self-container', () => ({
  SELF_HEALTH_PORT: 3042,
  inspectBosunContainer: async () => { throw new Error('not used'); },
  replaceBosunContainer: async () => { throw new Error('not used'); },
  restoreBosunContainer: async () => 'not used',
  removeBosunBackup: async () => undefined,
}));
vi.mock('./registry', () => ({ imageRevision: async () => ({ commit: null, digest: null }) }));

import { finishRolloutOnStart, watchSelfFinish, SELF_FINISH_POLL_MS } from './rollout';

const runningRollout = (stepStatus: 'restarting' | 'done' = 'restarting', over: Record<string, unknown> = {}) => ({
  id: '1', kind: 'update', target: 'abcdef1', from: null, image: 'ghcr.io/x/bosun:sha-abcdef1',
  started_by: 'alice', started_at: new Date().toISOString(), finished_at: null, status: 'running', backup: null,
  steps: [{ node: 'node-a', self: true, server_id: null, project: null, service: null, as: null, container: null, status: stepStatus, message: null, from: null }],
  ...over,
});

beforeEach(() => {
  retry.mockClear();
  store.clear();
  process.env.BOSUN_COMMIT = 'abcdef1234567890';
  healthState.healthy = true;
  healthState.leader = true;
  healthState.reachable = true;
  healthState.commit = 'abcdef1234567890';
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    status: healthState.healthy ? 'ok' : 'error',
    version: { commit: healthState.commit },
  }), { status: healthState.healthy ? 200 : 503 })));
});

afterEach(() => {
  vi.useRealTimers();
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
    const ok = { healthy: true, commit: 'abcdef1234', leader: true, reachable: true };
    expect(selfFinishReady(ok, 'abcdef1234')).toBe(true);
    for (const bad of [
      { ...ok, healthy: false }, { ...ok, leader: false }, { ...ok, reachable: false },
      { ...ok, commit: null }, { ...ok, commit: 'ffffff9999' },
    ]) expect(selfFinishReady(bad, 'abcdef1234')).toBe(false);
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
      const done = watchSelfFinish({ windowMs: 10_000, intervalMs: SELF_FINISH_POLL_MS });
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(done).resolves.toBe('waiting');
      expect(retry).not.toHaveBeenCalled();
      expect(JSON.parse(store.get('update.rollout')!).status).toBe('running');
    }
  });

  it('runs finish() once when the fast watcher and the 60 s tick race', async () => {
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', { id: 'race' })));
    const [watched, ticked] = await Promise.all([watchSelfFinish(), finishRolloutOnStart()]);
    expect(watched).toBe('done');
    expect(ticked).toBe('done');
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the restarting step belongs to another node', async () => {
    store.set('update.rollout', JSON.stringify(runningRollout('restarting', {
      id: 'other-node',
      steps: [{ node: 'node-b', self: false, server_id: null, project: null, service: null, as: null, container: null, status: 'restarting', message: null, from: null }],
    })));
    expect(await watchSelfFinish({ windowMs: 0 })).toBe('none');
    expect(retry).not.toHaveBeenCalled();
  });
});
