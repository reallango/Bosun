import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  servers: [] as Record<string, unknown>[],
  snapshots: [] as { data: string }[],
  dockerHosts: 0,
  config: {} as Record<string, string | null>,
  installed: [] as unknown[],
  system: [] as unknown[],
  repository: { builtin: true, stableRef: 'main', devRef: 'dev' },
  nodes: [] as unknown[],
  consoleErrors: [] as string[],
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async (sql: string) => {
      if (/SELECT name, hostname FROM servers/.test(sql)) {
        return { columns: ['name', 'hostname'], values: m.servers.map(s => [s.name, s.hostname]) };
      }
      if (/SELECT platform, os_type, os_version, is_online FROM servers/.test(sql)) {
        return {
          columns: ['platform', 'os_type', 'os_version', 'is_online'],
          values: m.servers.map(s => [s.platform, s.os_type, s.os_version, s.is_online]),
        };
      }
      if (/COUNT\(DISTINCT server_id\)/.test(sql)) return { columns: ['n'], values: [[m.dockerHosts]] };
      if (/SELECT data FROM host_snapshots/.test(sql)) return { columns: ['data'], values: m.snapshots.map(s => [s.data]) };
      throw new Error(`unexpected query: ${sql}`);
    },
  },
  rowsToObjects: (result: { columns: string[]; values: unknown[][] }) =>
    (result.values ?? []).map(values => Object.fromEntries(result.columns.map((column, index) => [column, values[index]]))),
}));

vi.mock('@/lib/db/migrations', () => ({
  getConfig: async (key: string) => m.config[key] ?? null,
  getCurrentVersion: async () => 31,
}));

vi.mock('@/lib/update/version', () => ({
  bosunVersion: () => ({ commit: 'abcdef0123456789', short: 'abcdef0', channel: 'dev', version: '0.3.0' }),
  commitTag: (commit: string) => `sha-${commit.slice(0, 7)}`,
}));

vi.mock('@/lib/update/nodes', () => ({
  listNodes: async () => m.nodes,
  configuredWebPort: async () => 3042,
}));

vi.mock('@/lib/widgets/package-store', () => ({
  listInstalledPackages: async () => m.installed,
}));

vi.mock('@/lib/widgets/repositories', () => ({
  selectedRepository: async () => m.repository,
}));

vi.mock('@/lib/widgets/system-packages', () => ({
  systemPackages: () => m.system,
}));

vi.mock('./console-buffer', () => ({
  recentConsoleErrors: () => m.consoleErrors,
}));

import { buildDiagnosticsReport } from './report';

const server = (name: string, hostname: string, platform: string, osType: string, osVersion: string, online: number) =>
  ({ name, hostname, platform, os_type: osType, os_version: osVersion, is_online: online });

beforeEach(() => {
  m.servers = [
    server('secret-host', '10.1.2.3', 'linux', 'ubuntu', '24.04', 1),
    server('other-host', 'other.example.lan', 'linux', 'debian', '12', 1),
    server('winbox', 'winbox.example.lan', 'windows', 'windows', '10.0.22631', 0),
  ];
  m.snapshots = [{ data: JSON.stringify({ ok: true, data: [{ name: 'secret-container', stack: 'secret-stack' }] }) }];
  m.dockerHosts = 1;
  m.config = {};
  m.installed = [
    {
      id: 'docker_containers', version: '1.6.0', source: 'github', widgetTypes: ['docker_containers'],
      manifest: { requires: { api: 18 } },
    },
    {
      id: 'future_widget', version: '2.0.0', source: 'upload', widgetTypes: ['future_widget'],
      manifest: { requires: { api: 99 } },
    },
  ];
  m.system = [{ id: 'cpu_memory', version: '0.0.1', widgetTypes: ['cpu_memory'] }];
  m.repository = { builtin: true, stableRef: 'main', devRef: 'dev' };
  m.nodes = [
    { id: 'node-a', leader: true, self: true, version: '0.3.0', commit: 'abcdef0123456789', apiLevel: 18 },
    { id: 'node-b', leader: false, self: false, version: '0.2.9', commit: '1234567890abcdef', apiLevel: 17 },
  ];
  m.consoleErrors = [];
});

describe('buildDiagnosticsReport', () => {
  it('gives a basic report to a non-admin: Bosun facts and page widget versions only', async () => {
    const report = await buildDiagnosticsReport({ full: false, widgetTypes: ['cpu_memory', 'docker_containers', 'nope'] });
    expect(report.level).toBe('basic');
    expect(report.bosun).toEqual({
      version: '0.3.0', commit: 'abcdef0', channel: 'dev', imageTag: 'sha-abcdef0', uptimeSec: expect.any(Number),
      nodeVersion: process.version, platform: process.platform, arch: process.arch, schemaVersion: 31, widgetApiLevel: 24,
    });
    expect(report.pageWidgets).toEqual([
      { type: 'cpu_memory', version: '0.0.1' },
      { type: 'docker_containers', version: '1.6.0' },
      { type: 'nope', version: 'unknown' },
    ]);
    expect(report.cluster).toBeUndefined();
    expect(report.servers).toBeUndefined();
    expect(report.widgets).toBeUndefined();
    expect(report.serverErrors).toBeUndefined();
  });

  it('gives a full report to an admin, with anonymised nodes and counts only', async () => {
    const report = await buildDiagnosticsReport({ full: true, widgetTypes: [] });
    expect(report.level).toBe('full');
    expect(report.cluster).toEqual({
      nodeCount: 2,
      leader: true,
      nodes: [
        { label: 'node 1 (this)', version: '0.3.0', commit: 'abcdef0', apiLevel: 18 },
        { label: 'node 2', version: '0.2.9', commit: '1234567', apiLevel: 17 },
      ],
      mixedVersions: true,
      update: null,
    });
    expect(report.servers).toEqual({
      total: 3, online: 2, offline: 1, linux: 2, windows: 1, platforms: { linux: 2, windows: 1 },
      os: [
        { label: 'Debian 12', count: 1 },
        { label: 'Ubuntu 24.04', count: 1 },
        { label: 'Windows 10.0.22631', count: 1 },
      ],
      dockerHosts: 1,
    });
    expect(report.widgets).toEqual({
      packages: [
        { id: 'cpu_memory', version: '0.0.1', source: 'builtin' },
        { id: 'docker_containers', version: '1.6.0', source: 'repository' },
        { id: 'future_widget', version: '2.0.0', source: 'custom' },
      ],
      repository: 'default',
      channel: 'Stable',
      blocked: ['future_widget (needs API 99)'],
    });
  });

  it('reports a rollout in progress from the stored record', async () => {
    m.config['update.rollout'] = JSON.stringify({
      target: 'fedcba9876543210', from: 'abcdef0123456789', status: 'running', started_at: new Date().toISOString(), kind: 'update',
    });
    const report = await buildDiagnosticsReport({ full: true });
    expect(report.cluster?.update).toEqual({ kind: 'update', from: 'abcdef0', to: 'fedcba9' });
  });

  it('never includes a server, container or stack name, or an address, in the error lines', async () => {
    m.config['widgets.source_ref'] = 'dev';
    m.consoleErrors = [
      'poll of secret-host (10.1.2.3) failed: connect to https://secret-host.example.com/api',
      'container secret-container of stack secret-stack exited',
      'ok line',
    ];
    const report = await buildDiagnosticsReport({ full: true });
    const json = JSON.stringify(report);
    expect(json).not.toContain('secret-host');
    expect(json).not.toContain('10.1.2.3');
    expect(json).not.toContain('secret-container');
    expect(json).not.toContain('secret-stack');
    expect(report.serverErrors).toEqual([
      'poll of <name> (<ip>) failed: connect to <url>',
      'container <name> of stack <name> exited',
      'ok line',
    ]);
    expect(report.widgets?.channel).toBe('Dev');
  });

  it('never exposes a selected widget repository URL', async () => {
    m.repository = { builtin: false, stableRef: 'main', devRef: 'dev' };
    m.config['widgets.source_ref'] = 'release';
    const report = await buildDiagnosticsReport({ full: true });
    expect(report.widgets?.repository).toBe('other repository');
    expect(report.widgets?.channel).toBe('custom');
    expect(JSON.stringify(report)).not.toContain('github.com');
  });
});
