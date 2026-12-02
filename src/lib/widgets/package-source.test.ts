import { describe, it, expect } from 'vitest';
import { listRemotePackages, fetchRemotePackage, isAllowedRef, SourceError, manifestHashOf } from './package-source';

const manifest = (id: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  schema: 1, id, name: id.toUpperCase(), version: '0.0.1',
  widgets: [{ type: `${id}_w`, display_name: id }], ...extra,
});

/** A fake GitHub: `files` maps repo paths to content. */
function fakeGithub(files: Record<string, string>, opts: { status?: number } = {}) {
  const calls: string[] = [];
  const f = async (url: string) => {
    calls.push(url);
    const respond = (status: number, body = '') => ({ ok: status < 400, status, headers: { get: () => null }, text: async () => body });
    if (opts.status) return respond(opts.status);
    const api = url.match(/api\.github\.com\/repos\/[^/]+\/[^/]+\/contents\/([^?]*)\?ref=/);
    if (api) {
      const dir = decodeURIComponent(api[1]);
      const children = new Map<string, string>();
      for (const p of Object.keys(files)) {
        if (!p.startsWith(dir + '/')) continue;
        const rest = p.slice(dir.length + 1);
        const first = rest.split('/')[0];
        children.set(first, rest.includes('/') ? 'dir' : 'file');
      }
      if (!children.size) return respond(404);
      return respond(200, JSON.stringify(Array.from(children).map(([name, type]) => ({ name, type, path: `${dir}/${name}` }))));
    }
    const raw = url.match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/(.*)$/);
    if (raw && files[raw[1]] !== undefined) return respond(200, files[raw[1]]);
    return respond(404);
  };
  return { f, calls };
}

describe('isAllowedRef', () => {
  it('only allows main and dev', () => {
    expect(isAllowedRef('main')).toBe(true);
    expect(isAllowedRef('dev')).toBe(true);
    for (const r of ['feature', '../x', 'main ', '', null, undefined, 3]) expect(isAllowedRef(r)).toBe(false);
  });
});

describe('listRemotePackages', () => {
  it('lists valid packages and reports invalid ones as skipped', async () => {
    const { f } = fakeGithub({
      'widgets/alpha/manifest.json': manifest('alpha'),
      'widgets/beta/manifest.json': manifest('wrong_id'),            // id must match the folder
      'widgets/gamma/manifest.json': '{not json',
      'widgets/ssh_terminal/manifest.json': manifest('ssh_terminal'), // system id
      'widgets/_template/manifest.json': manifest('tmpl'),            // underscore folders are ignored
      'widgets/README.md': 'hi',
    });
    const r = await listRemotePackages('main', f);
    expect(r.packages.map(p => p.id)).toEqual(['alpha']);
    expect(r.skipped.map(s => s.dir).sort()).toEqual(['beta', 'gamma', 'ssh_terminal']);
    expect(r.skipped.find(s => s.dir === 'beta')?.error).toMatch(/must match/);
  });

  it('treats a missing widgets/ folder as empty, but other failures as errors', async () => {
    expect((await listRemotePackages('dev', fakeGithub({}).f)).packages).toEqual([]);
    await expect(listRemotePackages('main', fakeGithub({}, { status: 500 }).f)).rejects.toBeInstanceOf(SourceError);
  });

  it('lists a package that needs a newer Bosun as not installable, with the reason', async () => {
    const { f } = fakeGithub({
      'widgets/future/manifest.json': manifest('future', { requires: { api: 99 } }),
      'widgets/current/manifest.json': manifest('current', { requires: { api: 3 } }),
      'widgets/plain/manifest.json': manifest('plain'),
    });
    const r = await listRemotePackages('main', f);
    // It is still listed (not skipped), so the admin sees why it cannot be installed.
    expect(r.packages.map(p => p.id)).toEqual(['current', 'future', 'plain']);
    expect(r.skipped).toEqual([]);
    const future = r.packages.find(p => p.id === 'future');
    expect(future?.installable).toBe(false);
    expect(future?.requiresApi).toBe(99);
    expect(future?.blockedReason).toBe('This widget needs a newer Bosun (widget API level 99; this Bosun has 21). Update Bosun first.');
    expect(r.packages.find(p => p.id === 'current')).toMatchObject({ requiresApi: 3, installable: true, blockedReason: null });
    expect(r.packages.find(p => p.id === 'plain')).toMatchObject({ requiresApi: 1, installable: true, blockedReason: null });
  });


  it('lists a package for a newer API before validating spec keys this Bosun does not know', async () => {
    const futureWidget = {
      type: 'future_w', display_name: 'Future',
      spec: { version: 1, data: { source: 'snapshot', section: 'services', permission: 'future.view' }, view: { type: 'future-view' } },
    };
    const { f } = fakeGithub({
      'widgets/future/manifest.json': manifest('future', {
        requires: { api: 99 },
        permissions: [{ id: 'future.view', label: 'View', description: 'View it', group: 'Future', defaultLevel: 'viewer', risk: 'low', scope: 'server' }],
        widgets: [futureWidget],
      }),
    });
    const r = await listRemotePackages('main', f);
    expect(r.skipped).toEqual([]);
    expect(r.packages[0]).toMatchObject({
      id: 'future', requiresApi: 99, installable: false,
      blockedReason: 'This widget needs a newer Bosun (widget API level 99; this Bosun has 21). Update Bosun first.',
    });
    expect(r.packages[0].manifest.name).toBe('FUTURE');
  });

  it('uses the selected repository, folder and branch', async () => {
    const { f, calls } = fakeGithub({ 'packages/alpha/manifest.json': manifest('alpha') });
    const r = await listRemotePackages('release', f, { repo: 'acme/widgets', path: 'packages' });
    expect(r.packages.map(p => p.id)).toEqual(['alpha']);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toMatch(/^https:\/\/(api\.github\.com\/repos|raw\.githubusercontent\.com)\/acme\/widgets\//);
    expect(calls.some(c => c.includes('ref=release') || c.includes('/release/'))).toBe(true);
  });
});

describe('fetchRemotePackage', () => {
  it('downloads the manifest and its text files', async () => {
    const { f } = fakeGithub({
      'widgets/alpha/manifest.json': manifest('alpha'),
      'widgets/alpha/actions/run.json': '{"run":true}',
      'widgets/alpha/README.md': 'docs',
    });
    const p = await fetchRemotePackage('main', 'alpha', f);
    expect(p.manifest.id).toBe('alpha');
    expect(p.files).toEqual({ 'actions/run.json': '{"run":true}', 'README.md': 'docs' });
  });

  it('refuses a package that needs a newer Bosun, and fetches one this Bosun can honour', async () => {
    const future = fakeGithub({ 'widgets/future/manifest.json': manifest('future', { requires: { api: 99 } }) });
    await expect(fetchRemotePackage('main', 'future', future.f)).rejects.toThrow(
      'This widget needs a newer Bosun (widget API level 99; this Bosun has 21). Update Bosun first.',
    );
    const current = fakeGithub({ 'widgets/current/manifest.json': manifest('current', { requires: { api: 3 } }) });
    const p = await fetchRemotePackage('main', 'current', current.f);
    expect(p.manifest.requires).toEqual({ api: 3 });
  });


  it('refuses a package for a newer API before validating its spec', async () => {
    const { f } = fakeGithub({
      'widgets/future/manifest.json': manifest('future', {
        requires: { api: 99 },
        widgets: [{ type: 'future_w', display_name: 'Future', spec: { version: 99 } }],
      }),
    });
    await expect(fetchRemotePackage('main', 'future', f)).rejects.toThrow(
      'This widget needs a newer Bosun (widget API level 99; this Bosun has 21). Update Bosun first.',
    );
  });

  it('refuses bad ids, invalid packages and unreadable files', async () => {
    const { f } = fakeGithub({ 'widgets/alpha/manifest.json': manifest('other'), 'widgets/beta/manifest.json': manifest('beta'), 'widgets/beta/bad name.txt': 'x' });
    await expect(fetchRemotePackage('main', '../etc', f)).rejects.toThrow(/Invalid package id/);
    await expect(fetchRemotePackage('main', 'alpha', f)).rejects.toThrow(/must match/);
    await expect(fetchRemotePackage('main', 'beta', f)).rejects.toThrow(/not allowed|not valid/);
    await expect(fetchRemotePackage('main', 'missing', f)).rejects.toThrow();
  });
});

describe('manifestHashOf', () => {
  it('is the same for the listed and the fetched manifest, and changes with any change to it', async () => {
    const files = { 'widgets/demo/manifest.json': manifest('demo'), 'widgets/demo/README.md': 'hi' };
    const listed = (await listRemotePackages('main', fakeGithub(files).f)).packages[0].manifest;
    const fetched = (await fetchRemotePackage('main', 'demo', fakeGithub(files).f)).manifest;
    expect(manifestHashOf(listed)).toMatch(/^[0-9a-f]{64}$/);
    expect(manifestHashOf(fetched)).toBe(manifestHashOf(listed));
    const changed = { ...files, 'widgets/demo/manifest.json': manifest('demo', { description: 'now different' }) };
    const later = (await fetchRemotePackage('main', 'demo', fakeGithub(changed).f)).manifest;
    expect(manifestHashOf(later)).not.toBe(manifestHashOf(listed));
  });
});
