import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FeedCache, communityAppsProvider, searchApps, type AppSummary } from './index';

const feed = fs.readFileSync(path.join(__dirname, '__fixtures__/community-feed-sample.json'), 'utf8');
const URL_ = 'https://feed.test/apps.json';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-src-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** A fake fetch that counts calls and answers from a script. */
function fakeFetch(steps: Array<() => Response | Promise<Response>>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const impl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url: String(url), headers: init?.headers ?? {} });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    return step();
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const ok = (body = feed, headers: Record<string, string> = { etag: '"v1"' }) => () => new Response(body, { status: 200, headers });

describe('FeedCache', () => {
  it('fetches once, keeps the feed on disk and answers from memory while fresh', async () => {
    const f = fakeFetch([ok()]);
    const cache = new FeedCache({ url: URL_, name: 'ca', dir, fetchImpl: f.impl });
    const a = await cache.load();
    const b = await cache.load();
    expect(f.calls).toHaveLength(1);
    expect(a.apps.map(x => x.name).sort()).toEqual(['UptimeKuma', 'whats-up-docker']);
    expect(b.stale).toBe(false);
    expect(fs.existsSync(path.join(dir, 'ca.json'))).toBe(true);
    expect(fs.readdirSync(dir).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });

  it('a new process reads the disk copy without fetching while it is fresh', async () => {
    const f1 = fakeFetch([ok()]);
    await new FeedCache({ url: URL_, name: 'ca', dir, fetchImpl: f1.impl }).load();
    const f2 = fakeFetch([ok()]);
    const again = await new FeedCache({ url: URL_, name: 'ca', dir, fetchImpl: f2.impl }).load();
    expect(f2.calls).toHaveLength(0);
    expect(again.apps).toHaveLength(2);
  });

  it('revalidates with the etag when the copy is old, and a 304 keeps it', async () => {
    let now = 1_000_000;
    const f = fakeFetch([ok(), () => new Response(null, { status: 304 })]);
    const cache = new FeedCache({ url: URL_, name: 'ca', dir, fetchImpl: f.impl, now: () => now, ttlMs: 1000 });
    await cache.load();
    now += 5000;
    const r = await cache.load();
    expect(f.calls[1].headers['if-none-match']).toBe('"v1"');
    expect(r.apps).toHaveLength(2);
    expect(r.stale).toBe(false);
    expect(r.fetchedAt).toBe(now);
  });

  it('serves the older copy, marked stale, when a refresh fails; fails when there is none', async () => {
    let now = 1;
    const f = fakeFetch([ok(), () => new Response('nope', { status: 503 })]);
    const cache = new FeedCache({ url: URL_, name: 'ca', dir, fetchImpl: f.impl, now: () => now, ttlMs: 10 });
    await cache.load();
    now += 100;
    expect((await cache.load()).stale).toBe(true);

    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'app-src-'));
    try {
      const bad = new FeedCache({ url: URL_, name: 'ca', dir: empty, fetchImpl: fakeFetch([() => new Response('nope', { status: 503 })]).impl });
      await expect(bad.load()).rejects.toThrow(/503/);
    } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  });

  it('refuses a feed that is too large, not JSON, or lists nothing, and keeps the old copy', async () => {
    const mk = (step: () => Response) => new FeedCache({ url: URL_, name: 'x', dir, fetchImpl: fakeFetch([step]).impl, maxBytes: 5000 });
    await expect(mk(() => new Response('x'.repeat(6000))).load()).rejects.toThrow(/larger/);
    await expect(mk(() => new Response('<html>')).load()).rejects.toThrow(/JSON/);
    await expect(mk(() => new Response('{"applist":[]}')).load()).rejects.toThrow(/no apps/);
    expect(fs.existsSync(path.join(dir, 'x.json'))).toBe(false);
  });

  it('joins concurrent loads into one request and refuses a non-https address', async () => {
    const f = fakeFetch([ok()]);
    const cache = new FeedCache({ url: URL_, name: 'ca', dir, fetchImpl: f.impl });
    await Promise.all([cache.load(), cache.load(), cache.load()]);
    expect(f.calls).toHaveLength(1);
    expect(() => new FeedCache({ url: 'http://feed.test/a.json', name: 'ca', dir })).toThrow(/https/);
  });
});

describe('searchApps', () => {
  const app = (name: string, extra: Partial<AppSummary> = {}): AppSummary => ({
    source: 's', id: name, name, image: `img/${name.toLowerCase()}`, overview: '', categories: [], icon: '', author: '', popularity: 0, updated: 0, ...extra,
  });
  const list = [
    app('Plex Media Server', { popularity: 100 }),
    app('Kuma Dash', { popularity: 5 }),
    app('UptimeKuma', { popularity: 50, categories: ['Tools:Utilities'], overview: 'Monitor your sites' }),
    app('Tautulli', { overview: 'Stats for Plex' }),
  ];
  it('ranks name matches above text matches and needs every word', () => {
    expect(searchApps(list, { query: 'plex' }).apps.map(a => a.name)).toEqual(['Plex Media Server', 'Tautulli']);
    expect(searchApps(list, { query: 'kuma' }).apps.map(a => a.name)).toEqual(['Kuma Dash', 'UptimeKuma']);
    expect(searchApps(list, { query: 'monitor sites' }).apps.map(a => a.name)).toEqual(['UptimeKuma']);
    expect(searchApps(list, { query: 'plex nothing' }).total).toBe(0);
  });
  it('filters by category (also its sub-categories), orders by popularity with no query, and pages', () => {
    expect(searchApps(list, { category: 'tools' }).apps.map(a => a.name)).toEqual(['UptimeKuma']);
    expect(searchApps(list, {}).apps.map(a => a.name)[0]).toBe('Plex Media Server');
    const page = searchApps(list, { limit: 2, offset: 2 });
    expect(page.total).toBe(4);
    expect(page.apps).toHaveLength(2);
  });
});

describe('communityAppsProvider', () => {
  it('searches the cached feed and gets one full record that converts for any host', async () => {
    const cache = new FeedCache({ url: URL_, name: 'ca', dir, fetchImpl: fakeFetch([ok()]).impl });
    const p = communityAppsProvider(cache);
    const r = await p.search({ query: 'uptime' });
    expect(r.apps.map(a => a.name)).toEqual(['UptimeKuma']);
    expect(r.categories.length).toBeGreaterThan(0);
    const rec = await p.get(r.apps[0].id);
    expect(rec?.image).toMatch(/uptime-kuma/);
    expect(rec?.ports.length).toBeGreaterThan(0);
    expect(await p.get('nobody/nothing')).toBeNull();
  });
});
