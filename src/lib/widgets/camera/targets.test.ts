import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Which cameras record on this node. A package without a camera must cost nothing: no further query, no process, no timer.
 */
const h = vi.hoisted(() => ({
  queries: [] as { sql: string; params: unknown[] }[],
  rows: [] as Record<string, unknown>[],
  servers: [] as Record<string, unknown>[],
  snapshots: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    query: async (sql: string, params: unknown[] = []) => {
      h.queries.push({ sql, params });
      const result = (objects: Record<string, unknown>[]) => {
        // rqlite answers rows of values with one column list; the mock turns the test's objects into that shape.
        const columns = [...new Set(objects.flatMap(o => Object.keys(o)))];
        return { results: [{ columns, types: columns.map(() => 'text'), values: objects.map(o => columns.map(c => (o[c] ?? null) as unknown)) }] };
      };
      if (sql.includes('FROM widgets w JOIN')) return result(h.rows);
      if (sql.includes('FROM servers')) return result(h.servers);
      if (sql.includes('FROM host_snapshots')) return result(h.snapshots);
      return result([]);
    },
  },
  rowsToObjects: (result: { results?: { columns: string[]; values: unknown[][] }[] }) => {
    const r = result.results?.[0];
    if (!r) return [];
    return r.values.map(v => Object.fromEntries(r.columns.map((c, i) => [c, v[i]])));
  },
}));

import { loadCameraTargets, invalidateCameraRows } from './targets';

const camera = { script: 'frames', args: { url: 'config.url' }, permission: 'webcam.camera', record: { when: { field: 'data.busy', equals: 1 } } };
const spec = { version: 2, scripts: { frames: { as: 'shell', linux: 'scripts/frames.sh', params: { url: { type: 'string' } } } }, camera };
const FILES = JSON.stringify({ 'scripts/frames.sh': '#!/bin/sh\necho frames\n' });

const row = (over: Record<string, unknown> = {}) => ({
  type: 'webcam', package_id: 'webcam', spec: JSON.stringify(spec), files: FILES,
  widget_id: 'w1', config: JSON.stringify({ url: 'http://cam' }), server_id: 's1', ...over,
});

beforeEach(() => {
  invalidateCameraRows();
  h.queries = [];
  h.rows = [];
  h.servers = [];
  h.snapshots = [];
});

describe('camera targets: a package without a camera costs nothing', () => {
  it('runs one query and nothing else when no widget has a camera', async () => {
    h.rows = [row({ spec: JSON.stringify({ version: 2, scripts: {} }) })];
    expect(await loadCameraTargets()).toEqual([]);
    expect(h.queries).toHaveLength(1);
    expect(h.queries[0].sql).toContain('FROM widgets w JOIN');
  });

  it('runs nothing at all when there are no widget instances', async () => {
    expect(await loadCameraTargets()).toEqual([]);
    expect(h.queries).toHaveLength(1);
  });

  it('reads the list of cameras once and reuses it, so the database is not asked every two seconds', async () => {
    h.rows = [];
    await loadCameraTargets();
    await loadCameraTargets();
    await loadCameraTargets();
    expect(h.queries).toHaveLength(1);
  });

  it('asks again after a package was installed or removed', async () => {
    await loadCameraTargets();
    invalidateCameraRows();
    await loadCameraTargets();
    expect(h.queries).toHaveLength(2);
  });
});

describe('camera targets: a camera that should record', () => {
  it('resolves the settings into one target with its own key', async () => {
    h.rows = [row()];
    h.servers = [{ id: 's1', name: 'Host', hostname: 'host', platform: 'linux', os_type: null, os_version: null }];
    h.snapshots = [{ section: 'pkg:webcam:snapshot', data: JSON.stringify({ data: { busy: 1 } }) }];
    const targets = await loadCameraTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({ serverId: 's1', widgetType: 'webcam', instanceId: 'w1', scriptId: 'frames', record: true });
    expect(targets[0].args).toEqual({ url: 'http://cam' });
  });

  it('marks a camera whose recording condition does not hold for the widget\'s own data as not recording', async () => {
    h.rows = [row()];
    h.servers = [{ id: 's1', name: 'Host', hostname: 'host', platform: 'linux', os_type: null, os_version: null }];
    h.snapshots = [{ section: 'pkg:webcam:snapshot', data: JSON.stringify({ data: { busy: 0 } }) }];
    const targets = await loadCameraTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0].record).toBe(false);
  });

  it('leaves out a widget whose server is gone (its folder is cleaned up instead)', async () => {
    h.rows = [row()];
    h.servers = [];
    expect(await loadCameraTargets()).toEqual([]);
  });

  it('reports a camera the package switches off in its settings, but does not record it', async () => {
    const off = { ...spec, camera: { ...camera, when: { field: 'config.camera', equals: true } } };
    h.rows = [row({ spec: JSON.stringify(off), config: JSON.stringify({ url: 'http://cam', camera: false }) })];
    h.servers = [{ id: 's1', name: 'Host', hostname: 'host', platform: 'linux', os_type: null, os_version: null }];
    h.snapshots = [{ section: 'pkg:webcam:snapshot', data: JSON.stringify({ data: { busy: 1 } }) }];
    const targets = await loadCameraTargets();
    // The camera is still configured, so its kept pictures must age out on their own terms instead of being deleted
    // with its folder: it is reported, and the recorder is told not to record it.
    expect(targets).toHaveLength(1);
    expect(targets[0].record).toBe(false);
    expect(targets[0].applies).toBe(false);
  });

  it('gives two widgets of the same camera the same key, so one process records both', async () => {
    h.rows = [row(), row({ widget_id: 'w2' })];
    h.servers = [{ id: 's1', name: 'Host', hostname: 'host', platform: 'linux', os_type: null, os_version: null }];
    h.snapshots = [{ section: 'pkg:webcam:snapshot', data: JSON.stringify({ data: { busy: 1 } }) }];
    const targets = await loadCameraTargets();
    expect(targets).toHaveLength(2);
    expect(targets[0].key).toBe(targets[1].key);
  });
});
