/**
 * The camera of one widget instance, worked out from the database: every route and tool starts here, so the arguments
 * (only ever the stored settings), the permission and the key that two widgets of the same camera share must all agree.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  spec: null as unknown,
  instance: { id: 'w1', config: { url: 'http://cam', camera: true } } as { id: string; config: Record<string, unknown> } | null,
  server: { id: 's1', name: 'Host', hostname: 'host', platform: 'linux' } as Record<string, unknown> | null,
  scriptText: '#!/bin/sh\necho frames\n' as string | null,
}));

vi.mock('@/lib/db/rqlite-client', () => {
  const result = (objects: Record<string, unknown>[]) => {
    const columns = [...new Set(objects.flatMap(o => Object.keys(o)))];
    return { results: [{ columns, types: columns.map(() => 'text'), values: objects.map(o => columns.map(c => (o[c] ?? null) as unknown)) }] };
  };
  return {
    rqlite: {
      query: async (sql: string) => {
        if (sql.includes('FROM servers')) return result(h.server ? [h.server] : []);
        if (sql.includes('FROM widgets')) return result(h.instance ? [{ id: h.instance.id, config: JSON.stringify(h.instance.config) }] : []);
        return result([]);
      },
    },
    rowsToObjects: (r: { results: { columns: string[]; values: unknown[][] }[] }) => {
      const first = r.results[0];
      if (!first) return [];
      return first.values.map(v => Object.fromEntries(first.columns.map((c, i) => [c, v[i]])));
    },
  };
});
vi.mock('@/lib/widgets/runtime/execute', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/widgets/runtime/execute')>();
  return {
    ...actual,
    loadWidgetSpec: async () => h.spec,
    loadInstance: async () => h.instance,
    loadScriptText: async () => h.scriptText,
    loadServer: async () => null,
  };
});
import { resolveCamera } from './from-spec';
import { RuntimeError } from '@/lib/widgets/runtime/execute';

const spec = (over: Record<string, unknown> = {}) => ({
  packageId: 'webcam',
  spec: {
    version: 2,
    camera: { script: 'frames', args: { url: 'config.url' }, permission: 'webcam.camera', status: 'summary' },
    scripts: {
      frames: {
        as: 'shell', linux: 'scripts/frames.sh',
        params: { url: { type: 'string', pattern: '^https?://.+$' }, interval_ms: { type: 'number' }, count: { type: 'number' } },
      },
    },
    ...over,
  },
});

beforeEach(() => {
  h.spec = spec();
  h.instance = { id: 'w1', config: { url: 'http://cam', camera: true, camera_every_sec: 10 } };
  h.server = { id: 's1', name: 'Host', hostname: 'host', platform: 'linux' };
  h.scriptText = '#!/bin/sh\necho frames\n';
});

describe('resolving a widget camera', () => {
  it('takes the arguments from the stored settings, never from a caller', async () => {
    const r = await resolveCamera('s1', 'webcam', 'w1');
    expect(r.target.args).toEqual({ url: 'http://cam' });
    expect(r.target.scriptId).toBe('frames');
    expect(r.target.permission).toBe('webcam.camera');
    expect(r.camera.status).toBe('summary');
    expect(r.instanceId).toBe('w1');
  });

  it('gives two widgets of the same camera the same key', async () => {
    const a = await resolveCamera('s1', 'webcam', 'w1');
    h.instance = { id: 'w2', config: { url: 'http://cam', camera: true } };
    const b = await resolveCamera('s1', 'webcam', 'w2');
    expect(a.target.key).toBe(b.target.key);
  });

  it('gives another server a different key', async () => {
    const a = await resolveCamera('s1', 'webcam', 'w1');
    h.server = { id: 's2', name: 'Other', hostname: 'other', platform: 'linux' };
    const b = await resolveCamera('s2', 'webcam', 'w1');
    expect(a.target.key).not.toBe(b.target.key);
  });

  it('answers 404 for a widget type that does not exist', async () => {
    h.spec = null;
    await expect(resolveCamera('s1', 'nope')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('answers 404, naming it, for a package without a camera', async () => {
    h.spec = { packageId: 'files', spec: { version: 2, scripts: {} } };
    await expect(resolveCamera('s1', 'files')).rejects.toMatchObject({ status: 404, code: 'NO_CAMERA' });
  });

  it('answers 409 when the widget switches its camera off', async () => {
    h.instance = { id: 'w1', config: { url: 'http://cam', camera: false } };
    h.spec = spec({ camera: { script: 'frames', args: { url: 'config.url' }, permission: 'webcam.camera', when: { field: 'config.camera', equals: true } } });
    await expect(resolveCamera('s1', 'webcam', 'w1')).rejects.toMatchObject({ status: 409, code: 'CAMERA_OFF' });
  });

  it('answers 404 when the widget is not on that server', async () => {
    h.instance = null;
    await expect(resolveCamera('s1', 'webcam')).rejects.toMatchObject({ status: 404 });
  });

  it('answers 409 when the package has no script for that host', async () => {
    h.scriptText = null;
    await expect(resolveCamera('s1', 'webcam', 'w1')).rejects.toMatchObject({ status: 409, code: 'PLATFORM_UNSUPPORTED' });
  });

  it('answers 404 for a server that does not exist', async () => {
    h.server = null;
    await expect(resolveCamera('s1', 'webcam', 'w1')).rejects.toBeInstanceOf(RuntimeError);
  });
});
