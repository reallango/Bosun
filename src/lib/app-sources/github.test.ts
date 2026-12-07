import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { appToFill, composeApps, fromTemplateXml, githubProvider, parseGithubLocation, parseXml } from './index';

const fx = (n: string) => fs.readFileSync(path.join(__dirname, '__fixtures__', n), 'utf8');

describe('parseXml', () => {
  it('reads attributes, text, CDATA, entities and repeated children', () => {
    const r = parseXml('<?xml version="1.0"?><!-- c --><A><B x="1">t &amp; &#65;</B><C><![CDATA[<raw>]]></C><D/><D>2</D></A>');
    expect(r).toEqual({ ok: true, value: { A: { B: { '@attributes': { x: '1' }, value: 't & A' }, C: '<raw>', D: ['', '2'] } } });
  });
  it('refuses DOCTYPE, bad nesting, junk and oversized input', () => {
    expect(parseXml('<!DOCTYPE a [<!ENTITY x "y">]><a/>').ok).toBe(false);
    expect(parseXml('<a><b></a></b>').ok).toBe(false);
    expect(parseXml('<a>').ok).toBe(false);
    expect(parseXml('<a/><b/>').ok).toBe(false);
    expect(parseXml('<a>' + 'x'.repeat(300_000) + '</a>').ok).toBe(false);
    expect(parseXml('<a>' + '<b>'.repeat(20) + '</b>'.repeat(20) + '</a>').ok).toBe(false);
  });
});

describe('fromTemplateXml', () => {
  it('reads an Unraid template into the same record the feed gives', () => {
    const r = fromTemplateXml(fx('unraid-template.xml'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.app).toMatchObject({ name: 'Example-App', image: 'ghcr.io/example/app:latest', network: 'bridge', webui: 'http://[IP]:[PORT:8080]/' });
    expect(r.app.overview).toBe('Example & test app. Second line.');
    expect(r.app.ports).toEqual([expect.objectContaining({ container: '8080', host: '8080', protocol: 'tcp' })]);
    expect(r.app.paths.map(p => p.container)).toEqual(['/data', '/var/run/docker.sock']);
    expect(r.app.variables.find(v => v.key === 'APP_PASSWORD')).toMatchObject({ required: true, mask: true, value: '' });
    expect(r.app.variables.find(v => v.key === 'TZ')?.value).toBe('Europe/Berlin');
    const fill = appToFill(r.app);
    expect(fill.fill.restart).toBe('always');
    expect(fill.risks.map(x => x.kind)).toContain('capability');
    expect(fill.notes.join('\n')).toMatch(/Docker socket|docker.sock/);
  });
  it('says what is wrong with a file that is not a template', () => {
    expect(fromTemplateXml('<project/>')).toEqual({ ok: false, error: expect.stringMatching(/not an Unraid template/) });
    expect(fromTemplateXml('<Container><Name>x</Name></Container>')).toEqual({ ok: false, error: expect.stringMatching(/no Name or Repository/) });
  });
});

describe('composeApps', () => {
  const r = composeApps(fx('compose-sample.yaml'), { source: 'github', fileLabel: 'o/r/compose.yaml', sourceName: 'https://github.com/o/r', idFor: s => `id-${s}` });
  it('makes one record per service that names an image, and skips build-only services', () => {
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.apps.map(a => a.id)).toEqual(['id-web', 'id-db']);
  });
  it('carries ports, volumes, variables, labels, restart, command and flags over, with notes for what it cannot', () => {
    if (!r.ok) throw new Error('no');
    const web = r.apps[0];
    expect(web).toMatchObject({ name: 'example-web', image: 'ghcr.io/example/web:1.2', restart: 'unless-stopped', postArgs: 'serve --port 80', extraParams: '--cap-add NET_ADMIN' });
    expect(web.ports.map(p => `${p.host}:${p.container}/${p.protocol}`)).toEqual(['8080:80/tcp', '90:90/udp'.replace('90:90', '9090:90'), '8443:443/tcp']);
    expect(web.paths.map(p => [p.host, p.container, p.mode])).toEqual([['', '/config', 'rw'], ['data', '/data', 'ro'], ['/var/run/docker.sock', '/var/run/docker.sock', 'rw']]);
    expect(web.variables.map(v => v.key)).toEqual(['TZ', 'SECRET_KEY', 'MODE']);
    expect(web.variables.find(v => v.key === 'SECRET_KEY')?.required).toBe(true);
    expect(web.variables.find(v => v.key === 'MODE')?.value).toBe('prod');
    expect(web.labels).toEqual([{ key: 'com.example.role', value: 'web' }]);
    const notes = (web.notes ?? []).join('\n');
    expect(notes).toMatch(/bound to 127.0.0.1/);
    expect(notes).toMatch(/relative to the compose file/);
    expect(notes).toMatch(/depends on other services/);
    expect(notes).toMatch(/healthcheck was not carried over/);
    const db = r.apps[1];
    expect(db.network).toBe('host');
    expect((db.notes ?? []).join('\n')).toMatch(/DB_PASSWORD/);
  });
  it('converts for the form like any other app, with the risks listed', () => {
    if (!r.ok) throw new Error('no');
    const f = appToFill(r.apps[0]);
    expect(f.fill.restart).toBe('unless-stopped');
    expect(f.fill.cmd).toEqual(['serve', '--port', '80']);
    expect(f.risks.map(x => x.kind)).toEqual(expect.arrayContaining(['capability']));
    expect(f.notes.join('\n')).toMatch(/docker.sock|Docker socket/);
  });
  it('refuses what is not a compose file', () => {
    const o = { source: 'github', fileLabel: 'x', sourceName: 'x', idFor: (s: string) => s };
    expect(composeApps('a: [', o).ok).toBe(false);
    expect(composeApps('services: 3', o).ok).toBe(false);
    expect(composeApps('services:\n  a:\n    build: .\n', o).ok).toBe(false);
  });
});

describe('parseGithubLocation', () => {
  it('accepts owner/repo and github.com links, with folder and branch', () => {
    expect(parseGithubLocation('owner/repo')).toEqual({ repo: 'owner/repo', ref: '', path: '' });
    expect(parseGithubLocation('https://github.com/owner/repo.git')).toEqual({ repo: 'owner/repo', ref: '', path: '' });
    expect(parseGithubLocation('github.com/owner/repo/tree/dev/apps/web')).toEqual({ repo: 'owner/repo', ref: 'dev', path: 'apps/web' });
    expect(parseGithubLocation('https://github.com/owner/repo/blob/main/compose.yaml')).toEqual({ repo: 'owner/repo', ref: 'main', path: 'compose.yaml' });
  });
  it('refuses other hosts, traversal and junk', () => {
    for (const bad of ['', 'plex', 'https://evil.test/owner/repo', 'https://github.com.evil.test/o/r', 'https://user@github.com/o/r', 'owner/re po', 'github.com/o/r/tree/main/../x', 'github.com/o/r/issues/1']) {
      expect(parseGithubLocation(bad), bad).toBeNull();
    }
  });
});

describe('githubProvider', () => {
  const tree: Record<string, unknown> = {
    'https://api.github.com/repos/o/r/contents/': [
      { name: 'compose.yaml', path: 'compose.yaml', type: 'file', size: 100 },
      { name: 'pom.xml', path: 'pom.xml', type: 'file', size: 100 },
      { name: 'templates', path: 'templates', type: 'dir', size: 0 },
      { name: 'src', path: 'src', type: 'dir', size: 0 },
    ],
    'https://api.github.com/repos/o/r/contents/templates': [{ name: 'app.xml', path: 'templates/app.xml', type: 'file', size: 100 }],
  };
  const files: Record<string, string> = {
    'https://raw.githubusercontent.com/o/r/HEAD/compose.yaml': fs.readFileSync(path.join(__dirname, '__fixtures__/compose-sample.yaml'), 'utf8'),
    'https://raw.githubusercontent.com/o/r/HEAD/pom.xml': '<project/>',
    'https://raw.githubusercontent.com/o/r/HEAD/templates/app.xml': fs.readFileSync(path.join(__dirname, '__fixtures__/unraid-template.xml'), 'utf8'),
  };
  const make = () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(String(url));
      if (String(url).startsWith('https://api.github.com/')) {
        const hit = tree[String(url)];
        if (String(url).includes('/o/missing')) return new Response('', { status: 404 });
        if (String(url).includes('/o/limited')) return new Response('', { status: 403 });
        return hit ? new Response(JSON.stringify(hit)) : new Response('[]');
      }
      const body = files[String(url)];
      return body === undefined ? new Response('', { status: 404 }) : new Response(body);
    }) as unknown as typeof fetch;
    return { p: githubProvider({ fetchImpl }), calls };
  };

  it('lists compose services and templates of a repository, skipping other xml files, and caches the answer', async () => {
    const { p, calls } = make();
    const r = await p.search({ query: 'o/r' });
    expect(r.apps.map(a => a.name).sort()).toEqual(['Example-App', 'example-web', 'postgres'.replace('postgres', 'db')].sort());
    const n = calls.length;
    await p.search({ query: 'https://github.com/o/r' });
    expect(calls.length).toBe(n);
    expect(calls.every(u => /^https:\/\/(api\.github\.com|raw\.githubusercontent\.com)\//.test(u))).toBe(true);
  });

  it('gets one record by the id a search gave', async () => {
    const { p } = make();
    const r = await p.search({ query: 'o/r' });
    const db = r.apps.find(a => a.name === 'db')!;
    const rec = await p.get(db.id);
    expect(rec).toMatchObject({ image: 'postgres:16', network: 'host', source: 'github' });
    expect(await p.get('o/r|HEAD|compose.yaml|nothing')).toBeNull();
    expect(await p.get('../../etc|HEAD|x|y')).toBeNull();
  });

  it('answers with a hint, not an error, for a query it does not understand or a repository it cannot read', async () => {
    const { p } = make();
    expect((await p.search({ query: 'plex' })).hint).toMatch(/owner\/repo/);
    expect((await p.search({ query: 'o/missing' })).hint).toMatch(/not found/);
    expect((await p.search({ query: 'o/limited' })).hint).toMatch(/limiting/);
    expect((await p.search({ query: 'o/empty' })).hint).toMatch(/No compose file/);
  });
});
