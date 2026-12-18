/**
 * Unraid's Community Apps feed (https://ca.unraid.net/assets/feed/applicationFeed.json, about 25 MB, `applist`): one entry per
 * template. Read once into a neutral AppRecord; see types.ts. The feed is data from the internet: every field is treated as
 * text, nothing is evaluated, and a field of the wrong type is ignored.
 *
 * Two template generations are in the feed: the current one (`Config`: a list of {@attributes: Name, Target, Default, Mode, Type
 * = Port | Path | Variable | Label | Device, ...} with the chosen value as `value`) and the first one (`Networking.Publish.Port`,
 * `Data.Volume`, `Environment.Variable`, 65 entries at the time of writing).
 */
import type { AppDevice, AppLabel, AppPath, AppPort, AppRecord, AppSummary, AppVariable } from './types';

export const COMMUNITY_APPS_SOURCE = 'community-apps';
export const COMMUNITY_APPS_FEED_URL = 'https://ca.unraid.net/assets/feed/applicationFeed.json';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
/** One entry or a list of them (the feed's XML-to-JSON turns a single child into an object). */
const many = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : isObj(v) ? [v] : []);
/** The feed keeps line breaks and markup in overviews; one plain paragraph is what a list shows. */
const plain = (v: unknown, max: number): string => str(v).replace(/\r/g, '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The id of an entry inside the feed: its template repository plus its name (names alone repeat across repositories). */
export function communityAppId(entry: Obj): string {
  return `${str(entry.Repo) || str(entry.Author)}/${str(entry.Name)}`;
}

/** Is this entry an installable container? (Plugins, entries without a repository and blacklisted or deprecated ones are not.) */
export function isContainerEntry(entry: unknown): entry is Obj {
  if (!isObj(entry)) return false;
  if (!str(entry.Name) || !str(entry.Repository)) return false;
  if (entry.Plugin || entry.Blacklist || entry.Deprecated || entry.CABlacklist) return false;
  return true;
}

export function fromCommunityEntry(entry: Obj): AppRecord {
  const ports: AppPort[] = [];
  const paths: AppPath[] = [];
  const variables: AppVariable[] = [];
  const notes: string[] = [];
  const labels: AppLabel[] = [];
  const devices: AppDevice[] = [];
  const modeOf = (m: string): 'rw' | 'ro' => (/^ro\b/.test(m) || m === 'r' ? 'ro' : 'rw');
  for (const c of many(entry.Config)) {
    const a = isObj(c['@attributes']) ? c['@attributes'] : {};
    const rawValue = str(c.value).trim();
    const name = str(a.Name);
    const target = str(a.Target);
    const description = plain(a.Description, 300);
    const def = str(a.Default).trim();
    let value = rawValue || def;
    // A template variable with a pipe list as Default is Unraid's dropdown; its first option is what the form starts with,
    // so fill that instead of the list itself (SIGNUPS_ALLOWED=true|false is not a boolean). A set value is never changed.
    if (str(a.Type) === 'Variable' && rawValue === '' && def.includes('|')) {
      const first = def.split('|')[0]?.trim() ?? '';
      if (first) {
        value = first;
        notes.push(`${name || target}: choose one of ${def} (first option filled in)`);
      }
    }
    switch (str(a.Type)) {
      case 'Port': if (target) ports.push({ name, container: target, host: value, protocol: str(a.Mode).toLowerCase() === 'udp' ? 'udp' : 'tcp', description, default: def }); break;
      case 'Path': if (target) paths.push({ name, container: target, host: value, mode: modeOf(str(a.Mode)), description, required: str(a.Required) === 'true', default: def }); break;
      case 'Variable': if (target) variables.push({ name, key: target, value, description, required: str(a.Required) === 'true', mask: str(a.Mask) === 'true', default: def }); break;
      case 'Label': if (target) labels.push({ key: target, value }); break;
      case 'Device': if (value) devices.push({ name, path: value }); break;
    }
  }
  // The first template generation.
  const pub = isObj(entry.Networking) && isObj(entry.Networking.Publish) ? entry.Networking.Publish : {};
  for (const p of many(pub.Port)) {
    const container = str(p.ContainerPort);
    if (container) ports.push({ name: `Port ${container}`, container, host: str(p.HostPort), protocol: str(p.Protocol).toLowerCase() === 'udp' ? 'udp' : 'tcp', description: '' });
  }
  const data = isObj(entry.Data) ? entry.Data : {};
  for (const v of many(data.Volume)) {
    const container = str(v.ContainerDir);
    if (container) paths.push({ name: `Path ${container}`, container, host: str(v.HostDir), mode: modeOf(str(v.Mode)), description: '', required: false });
  }
  const env = isObj(entry.Environment) ? entry.Environment : {};
  for (const v of many(env.Variable)) {
    const key = str(v.Name);
    if (key) variables.push({ name: key, key, value: str(v.Value), description: '', required: false, mask: false });
  }
  const legacyMode = isObj(entry.Networking) ? str(entry.Networking.Mode) : '';
  const categories = Array.isArray(entry.CategoryList) ? entry.CategoryList.map(str).filter(Boolean) : str(entry.Category).split(/\s+/).map(c => c.replace(/:.*$/, '')).filter(Boolean);
  return {
    source: COMMUNITY_APPS_SOURCE,
    id: communityAppId(entry),
    name: str(entry.Name),
    image: str(entry.Repository),
    overview: plain(entry.Overview, 600),
    categories,
    icon: str(entry.Icon),
    webui: str(entry.WebUI),
    support: str(entry.Support),
    registry: str(entry.Registry),
    templateUrl: str(entry.TemplateURL),
    network: str(entry.Network) || legacyMode || 'bridge',
    privileged: str(entry.Privileged) === 'true',
    ports, paths, variables, labels, devices,
    extraParams: str(entry.ExtraParams).trim(),
    postArgs: str(entry.PostArgs).trim(),
    notes: notes.length ? notes : undefined,
  };
}

export function summarizeCommunityEntry(entry: Obj): AppSummary {
  const categories = Array.isArray(entry.CategoryList) ? entry.CategoryList.map(str).filter(Boolean) : [];
  return {
    source: COMMUNITY_APPS_SOURCE,
    id: communityAppId(entry),
    name: str(entry.Name),
    image: str(entry.Repository),
    overview: plain(entry.Overview, 240),
    categories,
    icon: str(entry.Icon),
    author: str(entry.Author) || str(entry.Repo),
    popularity: Number(entry.downloads) > 0 ? Number(entry.downloads) : Number(entry.stars) > 0 ? Number(entry.stars) : 0,
    updated: Number(entry.LastUpdate) > 0 ? Number(entry.LastUpdate) : 0,
  };
}

export interface ParsedFeed {
  /** Unix seconds the feed says it was built. */
  updated: number;
  apps: AppSummary[];
  /** How many entries were left out (plugins, no repository, blacklisted, deprecated, no name). */
  skipped: number;
}

/** Reduce a parsed feed (`{applist: [...], last_updated_timestamp}`) to the summaries a search needs. */
export function parseFeed(feed: unknown): ParsedFeed {
  const list = isObj(feed) && Array.isArray(feed.applist) ? feed.applist : [];
  const apps: AppSummary[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const e of list) {
    if (!isContainerEntry(e)) { skipped++; continue; }
    const s = summarizeCommunityEntry(e);
    if (seen.has(s.id)) { skipped++; continue; }
    seen.add(s.id);
    apps.push(s);
  }
  const updated = isObj(feed) ? Number(feed.last_updated_timestamp) : 0;
  return { updated: updated > 0 ? updated : 0, apps, skipped };
}
