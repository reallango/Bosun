import fs from 'fs';
import { COMMUNITY_APPS_FEED_URL, COMMUNITY_APPS_SOURCE, communityAppId, fromCommunityEntry, isContainerEntry } from './community-apps';
import { FeedCache } from './feed-cache';
import { searchApps } from './search';
import type { AppSourceProvider, SearchOptions, SearchResult } from './provider';
import type { AppRecord } from './types';

/** Unraid's Community Apps feed as a source. Works for any Docker host: the record is neutral until it is converted. */
export function communityAppsProvider(cache = new FeedCache({ url: COMMUNITY_APPS_FEED_URL, name: 'community-apps' })): AppSourceProvider {
  let categories: string[] | null = null;
  let categoriesFor = 0;
  return {
    id: COMMUNITY_APPS_SOURCE,
    label: 'Community Apps',
    description: "Container templates from Unraid's Community Apps (a few thousand apps). They run on any Docker host.",
    async search(opts: SearchOptions): Promise<SearchResult> {
      const feed = await cache.load();
      if (!categories || categoriesFor !== feed.fetchedAt) {
        const set = new Set<string>();
        for (const a of feed.apps) for (const c of a.categories) set.add(c.split(':')[0]);
        categories = Array.from(set).sort();
        categoriesFor = feed.fetchedAt;
      }
      const { apps, total } = searchApps(feed.apps, opts);
      return { apps, total, updated: feed.updated, stale: feed.stale, categories };
    },
    async get(id: string): Promise<AppRecord | null> {
      const feed = await cache.load();
      const raw = JSON.parse(fs.readFileSync(feed.rawPath, 'utf8')) as { applist?: unknown[] };
      for (const e of raw.applist ?? []) {
        if (isContainerEntry(e) && communityAppId(e) === id) return fromCommunityEntry(e);
      }
      return null;
    },
  };
}
