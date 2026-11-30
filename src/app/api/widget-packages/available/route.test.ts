import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  installed: [] as Record<string, unknown>[],
  cluster: { minimum: 18 as number | null, nodes: [{ id: 'node-a', level: 18 as number | null }] },
}));

const repository = { id: 'bosun', name: 'Bosun', repo: 'reallango/Bosun', path: 'widgets', stableRef: 'main', devRef: 'dev', builtin: true, createdBy: null, createdAt: '' };
vi.mock('@/lib/widgets/package-routes', () => ({
  requirePackageAdmin: async () => ({ userId: 'u1' }),
  configuredSource: async () => ({ repository, ref: 'main' }),
}));
vi.mock('@/lib/widgets/package-store', () => ({
  listInstalledPackages: async () => state.installed,
  sameOrigin: () => true,
  isDifferentRepository: () => false,
}));
vi.mock('@/lib/widgets/cluster-level', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/widgets/cluster-level')>();
  return { ...actual, clusterApiState: async () => state.cluster };
});
vi.mock('@/lib/widgets/package-secrets', () => ({ packageSecretStatus: async () => ({}) }));

import { GET } from './route';

const manifest = (id: string, extra: Record<string, unknown> = {}) => ({
  schema: 1, id, name: id.toUpperCase(), version: '1.0.0',
  widgets: [{ type: `${id}_w`, display_name: id }],
  ...extra,
});

/** A fake GitHub with `widgets/<id>/manifest.json` for each id. */
function fakeGithub(manifests: Record<string, unknown>) {
  const files = Object.fromEntries(Object.entries(manifests).map(([id, raw]) => [`widgets/${id}/manifest.json`, JSON.stringify(raw)]));
  return async (url: string) => {
    const respond = (status: number, body = '') => ({ ok: status < 400, status, headers: { get: () => null }, text: async () => body });
    const api = url.match(/api\.github\.com\/repos\/[^/]+\/[^/]+\/contents\/([^?]*)\?ref=/);
    if (api) {
      const dir = decodeURIComponent(api[1]);
      const children = new Set<string>();
      let dirs = 0;
      for (const p of Object.keys(files)) {
        if (!p.startsWith(`${dir}/`)) continue;
        const rest = p.slice(dir.length + 1);
        children.add(rest.split('/')[0]);
        if (rest.includes('/')) dirs++;
      }
      if (!children.size) return respond(404);
      return respond(200, JSON.stringify(Array.from(children).map(name => ({
        name, type: dirs ? 'dir' : 'file', path: `${dir}/${name}`,
      }))));
    }
    const rawPath = url.match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/(.*)$/);
    if (rawPath && files[rawPath[1] as keyof typeof files] !== undefined) return respond(200, files[rawPath[1] as keyof typeof files]);
    return respond(404);
  };
}

afterEach(() => { vi.unstubAllGlobals(); });
beforeEach(() => {
  state.installed = [];
  state.cluster = { minimum: 18, nodes: [{ id: 'node-a', level: 18 }] };
});

describe('GET /api/widget-packages/available and the widget API level', () => {
  it('lists a package that needs a newer Bosun as not installable, with the reason', async () => {
    vi.stubGlobal('fetch', fakeGithub({
      future: manifest('future', { requires: { api: 99 } }),
      current: manifest('current', { requires: { api: 3 } }),
      plain: manifest('plain'),
    }));
    const res = await GET(new NextRequest('http://localhost/api/widget-packages/available?refresh=1'));
    expect(res.status).toBe(200);
    const body = await res.json();
    const byId = new Map(body.data.packages.map((p: { id: string }) => [p.id, p]));
    expect(byId.get('future')).toMatchObject({
      requiresApi: 99,
      installable: false,
      blockedReason: 'This widget needs a newer Bosun (widget API level 99; this Bosun has 18). Update Bosun first.',
    });
    expect(byId.get('current')).toMatchObject({ requiresApi: 3, installable: true, blockedReason: null });
    expect(byId.get('plain')).toMatchObject({ requiresApi: 1, installable: true, blockedReason: null });
    expect(body.data.apiLevel).toBe(18);
    expect(body.data.cluster).toEqual({ minimum: 18, lagging: [] });
    expect(body.data.banner).toMatchObject({ count: 1 });
    expect(body.data.banner.message).toContain('FUTURE 1.0.0 needs 99');
  });

  it('reports a newer installed version this node cannot run, with the installed row blocked', async () => {
    state.installed = [{
      id: 'gpu', name: 'GPU', version: '1.0.0', source: 'github', author: 'Bosun', sourceRepo: repository.repo,
      manifest: { requires: { api: 18 }, secrets: [] },
    }];
    vi.stubGlobal('fetch', fakeGithub({ gpu: manifest('gpu', { version: '2.0.0', requires: { api: 19 } }) }));
    const res = await GET(new NextRequest('http://localhost/api/widget-packages/available?refresh=1'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.installed).toEqual([{
      id: 'gpu', name: 'GPU', version: '1.0.0', requiresApi: 18,
      blockedUpdate: {
        version: '2.0.0', requiresApi: 19, reason: 'node', node: null,
        message: 'Update to 2.0.0 needs widget API 19 (this Bosun: 18). Update Bosun.',
      },
    }]);
    expect(body.data.banner).toMatchObject({ count: 1 });
    expect(body.data.banner.message).toContain('GPU 2.0.0 needs 19');
  });

  it('reports a blocked update that only a lagging cluster node holds back', async () => {
    state.installed = [{
      id: 'gpu', name: 'GPU', version: '1.0.0', source: 'github', author: 'Bosun', sourceRepo: repository.repo,
      manifest: { requires: { api: 18 }, secrets: [] },
    }];
    state.cluster = { minimum: 17, nodes: [{ id: 'node-a', level: 18 }, { id: 'node-old', level: 17 }] };
    vi.stubGlobal('fetch', fakeGithub({ gpu: manifest('gpu', { version: '2.0.0', requires: { api: 18 } }) }));
    const res = await GET(new NextRequest('http://localhost/api/widget-packages/available?refresh=1'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.installed[0].blockedUpdate).toMatchObject({
      version: '2.0.0', requiresApi: 18, reason: 'cluster', node: { id: 'node-old', level: 17 },
    });
    expect(body.data.installed[0].blockedUpdate.message).toContain('Finish updating the cluster');
    expect(body.data.banner).toBeNull();
  });
});
