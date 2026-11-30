import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const m = vi.hoisted(() => ({
  auth: null as unknown,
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

vi.mock('@/lib/auth/middleware', () => ({ requireUserSession: async () => m.auth }));
vi.mock('@/lib/diagnostics/console-buffer', () => ({
  installConsoleErrorBuffer: () => undefined,
  recentConsoleErrors: () => m.consoleErrors,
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
vi.mock('@/lib/widgets/package-store', () => ({ listInstalledPackages: async () => m.installed }));
vi.mock('@/lib/widgets/repositories', () => ({ selectedRepository: async () => m.repository }));
vi.mock('@/lib/widgets/system-packages', () => ({ systemPackages: () => m.system }));

import { GET } from './route';

const request = (query = '') => new NextRequest(`http://localhost/api/diagnostics/report${query}`);

beforeEach(() => {
  m.auth = { userId: 'u1', role: 'viewer' };
  m.servers = [
    { name: 'secret-host', hostname: '10.1.2.3', platform: 'linux', os_type: 'ubuntu', os_version: '24.04', is_online: 1 },
    { name: 'other-host', hostname: 'other.example.lan', platform: 'windows', os_type: 'windows', os_version: '11', is_online: 0 },
  ];
  m.snapshots = [{ data: JSON.stringify({ ok: true, data: [{ name: 'secret-container', stack: 'secret-stack' }] }) }];
  m.dockerHosts = 1;
  m.config = {};
  m.installed = [{
    id: 'docker_containers', version: '1.6.0', source: 'github', widgetTypes: ['docker_containers'], manifest: { requires: { api: 18 } },
  }];
  m.system = [{ id: 'cpu_memory', version: '0.0.1', widgetTypes: ['cpu_memory'] }];
  m.repository = { builtin: true, stableRef: 'main', devRef: 'dev' };
  m.nodes = [
    { id: 'node-a', leader: true, self: true, version: '0.3.0', commit: 'abcdef0123456789', apiLevel: 18 },
    { id: 'node-b', leader: false, self: false, version: '0.3.0', commit: 'abcdef0123456789', apiLevel: 18 },
  ];
  m.consoleErrors = [];
});

describe('GET /api/diagnostics/report', () => {
  it('gives a viewer the basic set', async () => {
    const res = await GET(request('?types=cpu_memory'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { data } = await res.json();
    expect(data.level).toBe('basic');
    expect(data.bosun.version).toBe('0.3.0');
    expect(data.pageWidgets).toEqual([{ type: 'cpu_memory', version: '0.0.1' }]);
    expect(data.cluster).toBeUndefined();
    expect(data.servers).toBeUndefined();
    expect(data.widgets).toBeUndefined();
    expect(data.serverErrors).toBeUndefined();
  });

  it('gives Full access the full set, without names or addresses', async () => {
    m.auth = { userId: 'u1', role: 'admin' };
    m.consoleErrors = [
      'poll of secret-host (10.1.2.3) failed at https://secret-host.example.com/api',
      'container secret-container of stack secret-stack exited',
    ];
    const res = await GET(request());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('secret-host');
    expect(text).not.toContain('10.1.2.3');
    expect(text).not.toContain('secret-container');
    expect(text).not.toContain('secret-stack');
    const { data } = JSON.parse(text);
    expect(data.level).toBe('full');
    expect(data.servers).toMatchObject({ total: 2, online: 1, offline: 1, linux: 1, windows: 1, dockerHosts: 1 });
    expect(data.cluster.nodes).toEqual([
      { label: 'node 1 (this)', version: '0.3.0', commit: 'abcdef0', apiLevel: 18 },
      { label: 'node 2', version: '0.3.0', commit: 'abcdef0', apiLevel: 18 },
    ]);
    expect(data.widgets.packages).toEqual([
      { id: 'cpu_memory', version: '0.0.1', source: 'builtin' },
      { id: 'docker_containers', version: '1.6.0', source: 'repository' },
    ]);
    expect(data.serverErrors).toEqual([
      'poll of <name> (<ip>) failed at <url>',
      'container <name> of stack <name> exited',
    ]);
  });

  it('returns the auth error unchanged', async () => {
    m.auth = NextResponse.json({ error: { message: 'Not authenticated', code: 'NOT_AUTHENTICATED' } }, { status: 401 });
    const res = await GET(request());
    expect(res.status).toBe(401);
  });
});
