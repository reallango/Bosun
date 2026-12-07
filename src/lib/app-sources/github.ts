import { composeApps } from './compose';
import { fromTemplateXml } from './template-xml';
import type { AppSourceProvider, SearchOptions, SearchResult } from './provider';
import type { AppRecord, AppSummary } from './types';
import { searchApps } from './search';

export const GITHUB_SOURCE = 'github';

const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const PATH_RE = /^(?!\/)(?!.*\.\.)(?!.*\/$)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const REF_RE = /^(?!\/)(?!.*\.\.)(?!.*\/$)[A-Za-z0-9._/-]{1,100}$/;
const COMPOSE_RE = /^(?:docker-)?compose(?:\.[A-Za-z0-9_-]+)?\.ya?ml$/i;
const EXTRA_DIRS = ['templates', 'unraid', 'docker', 'compose'];
const MAX_FILE = 256 * 1024;
const MAX_FILES = 30;

export interface GithubLocation { repo: string; ref: string; path: string }

/** `owner/repo`, `github.com/owner/repo`, or a link with `/tree/<ref>/<folder>` or `/blob/<ref>/<file>`. Anything else is null. */
export function parseGithubLocation(input: string): GithubLocation | null {
  let v = input.trim();
  if (!v || v.length > 300 || v.includes('..') || /%2e/i.test(v)) return null;
  if (/^(?:https?:\/\/)?(?:www\.)?github\.com\//i.test(v)) {
    if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
    let u: URL;
    try { u = new URL(v); } catch { return null; }
    if (!/^(www\.)?github\.com$/i.test(u.hostname) || u.username || u.password || u.port) return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const repo = `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`;
    if (!REPO_RE.test(repo)) return null;
    if (parts.length === 2) return { repo, ref: '', path: '' };
    if ((parts[2] === 'tree' || parts[2] === 'blob') && parts.length >= 4) {
      const ref = decodeURIComponent(parts[3]);
      const path = parts.slice(4).map(decodeURIComponent).join('/');
      if (!REF_RE.test(ref) || (path && !PATH_RE.test(path))) return null;
      return { repo, ref, path };
    }
    return null;
  }
  return REPO_RE.test(v) ? { repo: v, ref: '', path: '' } : null;
}

const idOf = (repo: string, ref: string, path: string, service: string): string => `${repo}|${ref || 'HEAD'}|${path}|${service}`;
function parseId(id: string): { repo: string; ref: string; path: string; service: string } | null {
  const [repo, ref, path, service = ''] = id.split('|');
  if (!repo || !REPO_RE.test(repo) || !REF_RE.test(ref ?? '') || !PATH_RE.test(path ?? '') || id.split('|').length > 4) return null;
  return { repo, ref, path, service };
}

interface Entry { name: string; path: string; type: string; size: number }

class Fail extends Error {}

export interface GithubOptions { fetchImpl?: typeof fetch; now?: () => number; ttlMs?: number }

/**
 * Public GitHub repositories as an app source: the picker is given `owner/repo` (or a link) and lists the compose services and
 * Unraid templates it finds in the root and in the folders `templates`, `unraid`, `docker` and `compose`. Only fixed GitHub hosts
 * are contacted; private repositories are not supported. Unauthenticated GitHub allows 60 requests an hour per address, so
 * results are cached for ten minutes.
 */
export function githubProvider(opts: GithubOptions = {}): AppSourceProvider {
  const f = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? 10 * 60_000;
  const cache = new Map<string, { at: number; apps: AppRecord[] }>();

  async function getJson(url: string): Promise<unknown> {
    const res = await f(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'bosun-app-sources' }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) throw new Fail('That repository, branch or folder was not found (private repositories are not supported).');
    if (res.status === 403 || res.status === 429) throw new Fail('GitHub is limiting requests from this server (60 an hour without a token). Try again later.');
    if (!res.ok) throw new Fail(`GitHub answered ${res.status}`);
    return res.json();
  }
  async function getText(repo: string, ref: string, path: string): Promise<string | null> {
    const res = await f(`https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref || 'HEAD').replace(/%2F/g, '/')}/${path}`, { headers: { 'user-agent': 'bosun-app-sources' }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length'));
    if (len > MAX_FILE) return null;
    const text = await res.text();
    return text.length > MAX_FILE ? null : text;
  }
  async function list(repo: string, ref: string, dir: string): Promise<Entry[]> {
    const url = `https://api.github.com/repos/${repo}/contents/${dir}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
    const body = await getJson(url);
    if (!Array.isArray(body)) return [];
    return body.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object').map(e => ({ name: String(e.name ?? ''), path: String(e.path ?? ''), type: String(e.type ?? ''), size: Number(e.size ?? 0) }));
  }

  async function scan(loc: GithubLocation): Promise<AppRecord[]> {
    const key = `${loc.repo}|${loc.ref}|${loc.path}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return hit.apps;
    const root = await list(loc.repo, loc.ref, loc.path);
    let entries = root;
    if (!loc.path) {
      const extra = root.filter(e => e.type === 'dir' && EXTRA_DIRS.includes(e.name.toLowerCase())).slice(0, 3);
      const more = await Promise.all(extra.map(d => list(loc.repo, loc.ref, d.path).catch(() => [] as Entry[])));
      entries = root.concat(...more);
    }
    const files = entries.filter(e => e.type === 'file' && e.size <= MAX_FILE && (COMPOSE_RE.test(e.name) || /\.xml$/i.test(e.name))).slice(0, MAX_FILES);
    const found = await Promise.all(files.map(e => appsOfFile(loc, e.path)));
    const apps = found.flat();
    cache.set(key, { at: now(), apps });
    if (cache.size > 100) cache.delete(cache.keys().next().value as string);
    return apps;
  }

  async function appsOfFile(loc: { repo: string; ref: string }, path: string): Promise<AppRecord[]> {
    const text = await getText(loc.repo, loc.ref, path).catch(() => null);
    if (text === null) return [];
    const label = `${loc.repo}/${path}`;
    if (/\.xml$/i.test(path)) {
      const r = fromTemplateXml(text);
      if (!r.ok) return [];
      return [{ ...r.app, source: GITHUB_SOURCE, id: idOf(loc.repo, loc.ref, path, ''), support: r.app.support || `https://github.com/${loc.repo}` }];
    }
    const r = composeApps(text, { source: GITHUB_SOURCE, fileLabel: label, sourceName: `https://github.com/${loc.repo}`, idFor: s => idOf(loc.repo, loc.ref, path, s) });
    return r.ok ? r.apps : [];
  }

  const summarize = (a: AppRecord): AppSummary => ({ source: a.source, id: a.id, name: a.name, image: a.image, overview: a.overview, categories: a.categories, icon: '', author: '', popularity: 0, updated: 0 });

  return {
    id: GITHUB_SOURCE,
    label: 'GitHub',
    description: 'Compose files and Unraid templates in a public GitHub repository. Type owner/repo or a link to the repository, a folder or a file, then press Enter.',
    placeholder: 'owner/repo or https://github.com/owner/repo',
    submit: true,
    async search(o: SearchOptions): Promise<SearchResult> {
      const empty = { apps: [], total: 0, updated: 0, stale: false, categories: [] };
      const loc = parseGithubLocation(o.query ?? '');
      if (!loc) return { ...empty, hint: 'Type a repository as owner/repo, or paste a github.com link.' };
      try {
        const apps = await scan(loc);
        if (apps.length === 0) return { ...empty, hint: 'No compose file or Unraid template with an image was found in that repository (root and the templates, unraid, docker and compose folders).' };
        const { apps: page, total } = searchApps(apps.map(summarize), { limit: o.limit, offset: o.offset });
        return { apps: page, total, updated: 0, stale: false, categories: [] };
      } catch (e) {
        if (e instanceof Fail) return { ...empty, hint: e.message };
        throw e;
      }
    },
    async get(id: string): Promise<AppRecord | null> {
      const p = parseId(id);
      if (!p) return null;
      const apps = await appsOfFile(p, p.path);
      return apps.find(a => a.id === idOf(p.repo, p.ref, p.path, p.service)) ?? null;
    },
  };
}
