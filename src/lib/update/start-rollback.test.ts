import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { TokenPayload } from '@/lib/auth/jwt';

const OLD = 'aaaaaaa111111111111111111111111111111111';
const NEW = 'bbbbbbb222222222222222222222222222222222';
const CID = 'abcdef123456';
const m = vi.hoisted(() => ({
  config: {} as Record<string, string | null>,
  imageRevision: vi.fn(),
  backup: vi.fn(),
  getNodes: vi.fn(),
  logAudit: vi.fn(),
  notify: vi.fn(),
  inspectBosunContainer: vi.fn(),
  replaceBosunContainer: vi.fn(),
  restoreBosunContainer: vi.fn(),
  removeBosunBackup: vi.fn(),
  listNodes: vi.fn(),
  getCurrentVersion: vi.fn(),
}));

const pkgs = vi.hoisted(() => ({
  snapshotPackages: vi.fn(),
  rollbackPackages: vi.fn(),
  listInstalledPackages: vi.fn(),
  clearPackageHolds: vi.fn(),
}));
vi.mock('@/lib/widgets/package-rollback', () => ({
  snapshotPackages: pkgs.snapshotPackages,
  rollbackPackages: pkgs.rollbackPackages,
  packageRollbackPreview: vi.fn(async () => []),
  describePackageRollback: () => null,
}));
vi.mock('@/lib/widgets/package-store', () => ({ listInstalledPackages: pkgs.listInstalledPackages }));
vi.mock('@/lib/widgets/package-hold', () => ({ clearPackageHolds: pkgs.clearPackageHolds }));

vi.mock('@/lib/db/migrations', () => ({
  getConfig: async (key: string) => m.config[key] ?? null,
  setConfig: async (key: string, value: string) => { m.config[key] = value; },
  SCHEMA_VERSION: 49,
  getCurrentVersion: m.getCurrentVersion,
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { backup: m.backup, getNodes: m.getNodes, getStatus: async () => null },
  rowsToObjects: () => [],
}));
vi.mock('@/lib/audit/logger', () => ({ logAudit: m.logAudit }));
vi.mock('@/lib/notifications/store', () => ({ notify: m.notify }));
vi.mock('@/lib/network/node-host', () => ({ nodeName: () => 'n1', detectNodeHost: async () => null, detectNodeHostWithReason: async () => ({ serverId: null, reason: null }), ownContainerIds: () => [] }));
vi.mock('./self-container', () => ({
  DEFAULT_SELF_HEALTH_SEC: 240,
  SELF_HEALTH_PORT: 3042,
  inspectBosunContainer: m.inspectBosunContainer,
  replaceBosunContainer: m.replaceBosunContainer,
  restoreBosunContainer: m.restoreBosunContainer,
  removeBosunBackup: m.removeBosunBackup,
}));
vi.mock('./registry', () => ({ imageRevision: m.imageRevision }));
vi.mock('./nodes', () => ({ listNodes: m.listNodes, configuredWebPort: async () => 3042, health: async () => ({ healthy: false, commit: null, channel: null, apiLevel: null }) }));

import { plan, startRollback } from './rollout';

const auth = { userId: 'u1', username: 'admin', role: 'admin' } as TokenPayload;
const at = '2026-05-01T10:00:00.000Z';

const finished = (over: Record<string, unknown> = {}) => JSON.stringify({
  target: NEW, from: OLD, status: 'done', started_at: at, finished_at: at, steps: [], ...over,
});

let dataDir = '';
beforeEach(() => {
  for (const key of Object.keys(m.config)) delete m.config[key];
  m.config['update.image'] = 'ghcr.io/reallango/bosun';
  m.config['update.channel'] = 'dev';
  m.imageRevision.mockReset();
  m.getCurrentVersion.mockReset().mockResolvedValue(49);
  m.backup.mockReset();
  m.logAudit.mockReset().mockResolvedValue(undefined);
  m.notify.mockReset().mockResolvedValue(true);
  m.inspectBosunContainer.mockReset().mockResolvedValue({
    id: CID, name: 'bosun', image: 'bosun:latest', project: 'bosun', service: 'bosun', running: true, raw: {},
  });
  m.replaceBosunContainer.mockReset().mockResolvedValue({ name: 'bosun', image: 'ghcr.io/reallango/bosun:sha-aaaaaaa', backup: 'bosun-bosun-prev', previous: 'bosun:latest', detached: true });
  m.restoreBosunContainer.mockReset().mockResolvedValue('rolled back to the previous image');
  m.removeBosunBackup.mockReset().mockResolvedValue(undefined);
  m.listNodes.mockReset().mockResolvedValue([]);
  pkgs.snapshotPackages.mockReset().mockResolvedValue([{ id: 'alpha', version: '1.0.0', source: 'bundled' }]);
  pkgs.listInstalledPackages.mockReset().mockResolvedValue([]);
  pkgs.rollbackPackages.mockReset().mockResolvedValue({
    choice: 'none', targetApiLevel: 10, restored: [], skipped: [], incompatible: [],
  });
  pkgs.clearPackageHolds.mockReset().mockResolvedValue(undefined);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-rollback-'));
  process.env.RQLITE_DATA_DIR = dataDir;
});
afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); delete process.env.RQLITE_DATA_DIR; });

describe('starting a rollback', () => {
  it('refuses while an update is running, before asking the registry or backing up', async () => {
    m.config['update.rollout'] = finished({ status: 'running', finished_at: null, started_at: new Date().toISOString() });
    await expect(startRollback(auth)).rejects.toMatchObject({ code: 'UPDATE_RUNNING', status: 409 });
    expect(m.imageRevision).not.toHaveBeenCalled();
    expect(m.backup).not.toHaveBeenCalled();
  });

  it('refuses when the last rollout has no previous commit', async () => {
    await expect(startRollback(auth)).rejects.toMatchObject({ code: 'NO_PREVIOUS' });
    m.config['update.rollout'] = finished({ from: null });
    await expect(startRollback(auth)).rejects.toMatchObject({ code: 'NO_PREVIOUS' });
    expect(m.imageRevision).not.toHaveBeenCalled();
    expect(m.backup).not.toHaveBeenCalled();
  });

  it('refuses when the registry no longer has the previous commit\'s image', async () => {
    m.config['update.rollout'] = finished();
    m.imageRevision.mockResolvedValue({ commit: null, digest: null });
    await expect(startRollback(auth)).rejects.toMatchObject({ code: 'NO_IMAGE', status: 409 });
    expect(m.imageRevision).toHaveBeenCalledWith('ghcr.io/reallango/bosun', 'sha-aaaaaaa');
    expect(m.backup).not.toHaveBeenCalled();
  });

  it('refuses when the image tag was built from another commit', async () => {
    m.config['update.rollout'] = finished();
    m.imageRevision.mockResolvedValue({ commit: 'ccccccc333333333333333333333333333333333', digest: null });
    await expect(startRollback(auth)).rejects.toMatchObject({ code: 'NO_IMAGE' });
    expect(m.backup).not.toHaveBeenCalled();
  });

  it('refuses when the target build cannot open the database, before the backup and any package rollback', async () => {
    m.config['update.rollout'] = finished({ from_schema: 48 });
    m.imageRevision.mockResolvedValue({ commit: OLD, digest: 'sha256:old', schemaVersion: 48 });
    m.getCurrentVersion.mockResolvedValue(49);

    await expect(startRollback(auth)).rejects.toMatchObject({ code: 'SCHEMA_TOO_NEW', status: 409 });
    expect(m.backup).not.toHaveBeenCalled();
    expect(pkgs.clearPackageHolds).not.toHaveBeenCalled();
    expect(pkgs.rollbackPackages).not.toHaveBeenCalled();
    expect(m.replaceBosunContainer).not.toHaveBeenCalled();
  });

  it('falls back to the image label when the record being undone has no schema version', async () => {
    m.config['update.rollout'] = finished();
    m.imageRevision.mockResolvedValue({ commit: OLD, digest: '', schemaVersion: 48 });

    await expect(startRollback(auth)).rejects.toMatchObject({ code: 'SCHEMA_TOO_NEW' });
    expect(m.backup).not.toHaveBeenCalled();
  });

  it('records the schema version the cluster ran before the rollback, and allows a target that knows the database', async () => {
    m.config['update.rollout'] = finished({ from_schema: 49 });
    m.imageRevision.mockResolvedValue({ commit: OLD, digest: '', schemaVersion: 49 });
    m.backup.mockResolvedValue(Buffer.from('sqlite'));
    m.listNodes.mockResolvedValue([node()]);

    const rollout = await startRollback(auth);

    expect(rollout.from_schema).toBe(49);
    expect(JSON.parse(m.config['update.rollout']!)).toMatchObject({ from_schema: 49 });
    expect(m.backup).toHaveBeenCalled();
  });

  it('plans an update from Docker inspect, with no stack widget installed', async () => {
    const { steps, problems } = await plan([{
      id: 'n1', leader: true, reachable: true, web: 'http://n1:3042', healthy: true, commit: NEW, channel: 'dev', self: true,
      record: { server_id: 's1', container_id: CID, commit: NEW, at },
    } as never]);
    expect(problems).toEqual([]);
    expect(steps[0]).toMatchObject({ node: 'n1', container: 'bosun', project: 'bosun', service: 'bosun', as: 'bosun:latest' });
    expect(m.inspectBosunContainer).toHaveBeenCalledWith('s1', CID);
  });

  it('starts a rollback to the previous commit, with a backup and kind "rollback"', async () => {
    m.config['update.rollout'] = finished();
    m.imageRevision.mockResolvedValue({ commit: OLD, digest: 'sha256:old' });
    m.backup.mockResolvedValue(Buffer.from('sqlite'));
    m.listNodes.mockResolvedValue([{
      id: 'n1', leader: true, reachable: true, web: 'http://n1:3042', healthy: true, commit: NEW, channel: 'dev', self: true,
      record: { server_id: 's1', container_id: CID, commit: NEW, at },
    }]);
    const rollout = await startRollback(auth);

    expect(rollout).toMatchObject({
      kind: 'rollback', target: OLD, from: NEW, image: 'ghcr.io/reallango/bosun:sha-aaaaaaa',
    });
    expect(rollout.steps[0]).toMatchObject({ node: 'n1', self: true, from: NEW });
    expect(m.imageRevision).toHaveBeenCalledWith('ghcr.io/reallango/bosun', 'sha-aaaaaaa');
    expect(m.backup).toHaveBeenCalled();
    expect(rollout.backup && fs.existsSync(rollout.backup)).toBe(true);
    expect(JSON.parse(m.config['update.rollout']!)).toMatchObject({ kind: 'rollback', target: OLD, from: NEW });
    expect(m.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'bosun.rollback_start' }));
    // No widget is involved: core inspects the node's own container and recreates it with the new image.
    expect(m.inspectBosunContainer).toHaveBeenCalledWith('s1', CID);
    await vi.waitFor(() => expect(m.replaceBosunContainer).toHaveBeenCalledWith(
      's1', expect.objectContaining({ name: 'bosun' }), 'ghcr.io/reallango/bosun:sha-aaaaaaa',
      expect.objectContaining({ self: true, commit: OLD }),
    ));
  });

  const node = (over: Record<string, unknown> = {}) => ({
    id: 'n1', leader: true, reachable: true, web: 'http://n1:3042', healthy: true, commit: NEW, channel: 'dev',
    version: '0.2.0', apiLevel: 15, self: true, record: { server_id: 's1', container_id: CID, commit: NEW, at },
    ...over,
  });

  it('does not report the node a fresh rollout is replacing, but still reports another offline node', async () => {
    const down = node({ reachable: false, healthy: false });
    const other = node({ id: 'n2', self: false, reachable: false, healthy: false, record: { server_id: 's2', container_id: 'x', commit: NEW, at } });
    expect((await plan([down])).problems).toHaveLength(1);
    expect((await plan([down], { updating: new Set(['n1']) })).problems).toEqual([]);
    const both = await plan([down, other], { updating: new Set(['n1']) });
    expect(both.problems).toHaveLength(1);
    expect(both.problems[0]).toContain('n2');
  });

  it('says why a node has no server, from the reason that node recorded', async () => {
    const { problems } = await plan([node({
      id: 'n2', self: false, record: { server_id: null, container_id: null, commit: NEW, at, reason: { no_access: ['node1'], asked: 1 } },
    })]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('n2 has not found which server it runs on');
    expect(problems[0]).toContain('could not ask node1');
    expect(problems[0]).toContain('docker group');
    expect(problems[0]).not.toContain('Wake-on-LAN');
  });

  it('gives a general answer for a record without a reason, without the Wake-on-LAN advice', async () => {
    const { problems } = await plan([node({ id: 'n2', self: false, record: { server_id: null, container_id: null, commit: NEW, at } })]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('n2 has not found which server it runs on');
    expect(problems[0]).toContain('It did not record why');
    expect(problems[0]).toContain('Add the server this node runs on');
    expect(problems[0]).not.toContain('older build');
    expect(problems[0]).not.toContain('Wake-on-LAN');
  });

  it('reports a failed lookup as such, and does not send the user to add a server', async () => {
    const { problems } = await plan([node({
      id: 'n2', self: false, record: { server_id: null, container_id: null, commit: NEW, at, reason: { lookup_failed: true } },
    })]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('The lookup failed');
    expect(problems[0]).not.toContain('Settings → Servers');
  });

  it('does not advise adding a server when Bosun is not in a container', async () => {
    const { problems } = await plan([node({
      id: 'n2', self: false, record: { server_id: null, container_id: null, commit: NEW, at, reason: { no_container: true } },
    })]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('Bosun updates itself only when it runs in Docker');
    expect(problems[0]).not.toContain('Settings → Servers');
  });

  it('records the installed packages and both API levels when a rollback starts', async () => {
    m.config['update.rollout'] = finished({ from_api_level: 10, packages: [{ id: 'alpha', version: '1.0.0', source: 'bundled' }] });
    m.imageRevision.mockResolvedValue({ commit: OLD, digest: 'sha256:old', apiLevel: 9 });
    m.backup.mockResolvedValue(Buffer.from('sqlite'));
    m.listNodes.mockResolvedValue([node()]);
    pkgs.snapshotPackages.mockResolvedValue([{ id: 'alpha', version: '2.0.0', source: 'bundled' }]);

    const rollout = await startRollback(auth);

    expect(rollout).toMatchObject({ target: OLD, from: NEW, from_api_level: 15, to_api_level: 10 });
    expect(rollout.packages).toEqual([{ id: 'alpha', version: '2.0.0', source: 'bundled' }]);
    // The rollout being undone knows the level the target build has; the image label (9) is only the fallback.
    expect(JSON.parse(m.config['update.rollout']!)).toMatchObject({
      from_api_level: 15, to_api_level: 10, packages: [{ id: 'alpha', version: '2.0.0', source: 'bundled' }],
    });
  });

  it('falls back to the image label when the record being undone has no API level', async () => {
    m.config['update.rollout'] = finished();
    m.imageRevision.mockResolvedValue({ commit: OLD, digest: '', apiLevel: 9 });
    m.backup.mockResolvedValue(Buffer.from('sqlite'));
    m.listNodes.mockResolvedValue([node()]);

    const rollout = await startRollback(auth);

    expect(rollout.to_api_level).toBe(9);
  });

  it('rolls the chosen packages back before replacing any node, and records the outcome', async () => {
    m.config['update.rollout'] = finished({ from_api_level: 10, packages: [{ id: 'alpha', version: '1.0.0', source: 'bundled' }] });
    m.imageRevision.mockResolvedValue({ commit: OLD, digest: '', apiLevel: 10 });
    m.backup.mockResolvedValue(Buffer.from('sqlite'));
    m.listNodes.mockResolvedValue([node()]);
    pkgs.listInstalledPackages.mockResolvedValue([{ id: 'alpha' }]);
    const outcome = {
      choice: 'all' as const, targetApiLevel: 10,
      restored: [{ id: 'alpha', name: 'Alpha', from: '2.0.0', to: '1.0.0', ok: true, reason: null }],
      skipped: [], incompatible: [],
    };
    pkgs.rollbackPackages.mockResolvedValue(outcome);

    const rollout = await startRollback(auth, undefined, 'all');

    expect(pkgs.rollbackPackages).toHaveBeenCalledWith(expect.objectContaining({
      choice: 'all', targetApiLevel: 10, holdApiLevel: 15,
      snapshot: [{ id: 'alpha', version: '1.0.0', source: 'bundled' }],
    }));
    expect(pkgs.clearPackageHolds).toHaveBeenCalled();
    expect(pkgs.clearPackageHolds.mock.invocationCallOrder[0])
      .toBeLessThan(pkgs.rollbackPackages.mock.invocationCallOrder[0]);
    expect(rollout.package_rollback).toEqual(outcome);
    await vi.waitFor(() => expect(m.replaceBosunContainer).toHaveBeenCalled());
    expect(pkgs.rollbackPackages.mock.invocationCallOrder[0])
      .toBeLessThan(m.replaceBosunContainer.mock.invocationCallOrder[0]);
  });

  it('does not roll packages back by default', async () => {
    m.config['update.rollout'] = finished({ from_api_level: 10 });
    m.imageRevision.mockResolvedValue({ commit: OLD, digest: '', apiLevel: 10 });
    m.backup.mockResolvedValue(Buffer.from('sqlite'));
    m.listNodes.mockResolvedValue([node()]);

    await startRollback(auth);

    expect(pkgs.rollbackPackages).toHaveBeenCalledWith(expect.objectContaining({ choice: 'none' }));
  });
});
