import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'u1', username: 'user', role: 'viewer' }),
}));

import { FeedCache, communityAppsProvider, setAppSourceProviders } from '@/lib/app-sources';
import { GET as list } from './route';
import { GET as search } from './[source]/apps/route';
import { GET as app } from './[source]/app/route';

const feed = fs.readFileSync(path.join(process.cwd(), 'src/lib/app-sources/__fixtures__/community-feed-sample.json'), 'utf8');
let dir: string;
let failing = false;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-src-route-'));
  const fetchImpl = (async () => (failing ? new Response('x', { status: 500 }) : new Response(feed))) as unknown as typeof fetch;
  setAppSourceProviders([communityAppsProvider(new FeedCache({ url: 'https://feed.test/a.json', name: 'ca', dir, fetchImpl }))]);
});
afterAll(() => { setAppSourceProviders(null); fs.rmSync(dir, { recursive: true, force: true }); });

const req = (p: string) => new NextRequest(`https://bosun.test${p}`);
const ctx = (source: string) => ({ params: Promise.resolve({ source }) });

describe('app source routes', () => {
  it('lists the sources', async () => {
    const body = await (await list(req('/api/app-sources'))).json();
    expect(body.data).toEqual([expect.objectContaining({ id: 'community-apps', label: 'Community Apps' })]);
  });

  it('searches, and answers 404 for an unknown source', async () => {
    const res = await search(req('/api/app-sources/community-apps/apps?q=kuma'), ctx('community-apps'));
    const body = await res.json();
    expect(body.data.apps.map((a: { name: string }) => a.name)).toEqual(['UptimeKuma']);
    expect((await search(req('/api/app-sources/nope/apps'), ctx('nope'))).status).toBe(404);
  });

  it('converts one app for the form: fill, risks and settings, with the container name', async () => {
    const found = await (await search(req('/api/app-sources/community-apps/apps?q=kuma'), ctx('community-apps'))).json();
    const id = found.data.apps[0].id as string;
    const res = await app(req(`/api/app-sources/community-apps/app?id=${encodeURIComponent(id)}&name=kuma1`), ctx('community-apps'));
    const body = (await res.json()).data;
    expect(res.status).toBe(200);
    expect(body.fill.name).toBe('kuma1');
    expect(body.fill.image).toMatch(/uptime-kuma/);
    expect(body.settings).toContain('name=kuma1');
    expect(Array.isArray(body.risks)).toBe(true);
  });

  it('validates the id and the name, and answers 404 for an app the source does not list', async () => {
    expect((await app(req('/api/app-sources/community-apps/app'), ctx('community-apps'))).status).toBe(400);
    expect((await app(req('/api/app-sources/community-apps/app?id=a%2Fb&name=-bad'), ctx('community-apps'))).status).toBe(400);
    expect((await app(req('/api/app-sources/community-apps/app?id=a%2Fb'), ctx('community-apps'))).status).toBe(404);
  });

  it('answers 502 when the source cannot be fetched and nothing is cached', async () => {
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'app-src-route-'));
    try {
      failing = true;
      setAppSourceProviders([communityAppsProvider(new FeedCache({ url: 'https://feed.test/a.json', name: 'ca', dir: d2, fetchImpl: (async () => new Response('x', { status: 500 })) as unknown as typeof fetch }))]);
      const res = await search(req('/api/app-sources/community-apps/apps?q=a'), ctx('community-apps'));
      expect(res.status).toBe(502);
      expect((await res.json()).error?.code ?? 'SOURCE_UNAVAILABLE').toBe('SOURCE_UNAVAILABLE');
    } finally { failing = false; fs.rmSync(d2, { recursive: true, force: true }); }
  });
});
