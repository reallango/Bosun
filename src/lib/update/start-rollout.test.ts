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

import { startRollout } from './rollout';

const auth = { userId: 'u1', username: 'admin', role: 'admin' } as TokenPayload;
const at = '2026-05-01T10:00:00.000Z';
let dataDir = '';

beforeEach(() => {
  for (const key of Object.keys(m.config)) delete m.config[key];
  m.config['update.image'] = 'ghcr.io/reallango/bosun';
  m.config['update.channel'] = 'dev';
  m.imageRevision.mockReset();
  m.getCurrentVersion.mockReset().mockResolvedValue(49);
  m.backup.mockReset().mockResolvedValue(Buffer.from('sqlite'));
  m.getNodes.mockReset();
  m.logAudit.mockReset().mockResolvedValue(undefined);
  m.notify.mockReset().mockResolvedValue(true);
  m.inspectBosunContainer.mockReset().mockResolvedValue({
    id: CID, name: 'bosun', image: 'bosun:latest', project: 'bosun', service: 'bosun', running: true, raw: {},
  });
  // Fail the node replacement at once, so the background rollout does not wait 15 seconds in this test.
  m.replaceBosunContainer.mockReset().mockRejectedValue(new Error('not used in this test'));
  m.restoreBosunContainer.mockReset().mockResolvedValue('rolled back');
  m.removeBosunBackup.mockReset().mockResolvedValue(undefined);
  m.listNodes.mockReset();
  pkgs.snapshotPackages.mockReset().mockResolvedValue([{ id: 'alpha', version: '1.0.0', source: 'bundled' }]);
  pkgs.listInstalledPackages.mockReset().mockResolvedValue([]);
  pkgs.rollbackPackages.mockReset();
  pkgs.clearPackageHolds.mockReset().mockResolvedValue(undefined);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-rollout-'));
  process.env.RQLITE_DATA_DIR = dataDir;
});
afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); delete process.env.RQLITE_DATA_DIR; });

const node = (over: Record<string, unknown> = {}) => ({
  id: 'n1', leader: true, reachable: true, web: 'http://n1:3042', healthy: true, commit: OLD, channel: 'dev',
  apiLevel: 10, self: true, record: { server_id: 's1', container_id: CID, commit: OLD, at },
  ...over,
});

describe('starting an update records what a later rollback needs', () => {
  it('snapshots the installed packages and stores both API levels', async () => {
    m.imageRevision.mockResolvedValue({ commit: NEW, digest: 'sha256:new', apiLevel: 15 });
    m.listNodes.mockResolvedValue([node()]);

    const rollout = await startRollout(auth);

    expect(rollout).toMatchObject({ kind: 'update', target: NEW, from: OLD, from_api_level: 10, to_api_level: 15 });
    expect(rollout.packages).toEqual([{ id: 'alpha', version: '1.0.0', source: 'bundled' }]);
    expect(pkgs.snapshotPackages).toHaveBeenCalled();
    expect(pkgs.clearPackageHolds).toHaveBeenCalled();
    expect(JSON.parse(m.config['update.rollout']!)).toMatchObject({
      from_api_level: 10, to_api_level: 15, packages: [{ id: 'alpha', version: '1.0.0', source: 'bundled' }],
    });
  });

  it('leaves the target level unknown when the image has no label', async () => {
    m.imageRevision.mockResolvedValue({ commit: NEW, digest: 'sha256:new', apiLevel: null });
    m.listNodes.mockResolvedValue([node()]);

    const rollout = await startRollout(auth);

    expect(rollout.from_api_level).toBe(10);
    expect(rollout.to_api_level).toBeNull();
  });
});
