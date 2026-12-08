import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseFeed, type ParsedFeed } from './community-apps';

/** Where fetched feeds are kept (a cache: safe to delete). */
export function appSourcesDir(): string {
  return process.env.BOSUN_APP_SOURCES_DIR || path.join(os.tmpdir(), 'bosun-app-sources');
}

export interface FeedCacheOptions {
  /** A plain https URL on a fixed host; never taken from a request. */
  url: string;
  /** Cache file name stem. */
  name: string;
  dir?: string;
  /** How long a copy counts as fresh. Default 12 hours. */
  ttlMs?: number;
  /** The feed is about 25 MB; refuse anything much larger. Default 64 MiB. */
  maxBytes?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface LoadedFeed extends ParsedFeed {
  /** The raw feed file on disk, for reading one full entry. */
  rawPath: string;
  fetchedAt: number;
  stale: boolean;
}

interface Meta { fetchedAt: number; etag: string; lastModified: string }

/**
 * A feed fetched from one fixed URL and kept on disk and in memory: the summaries for searching, and the raw file so one
 * full entry can be read when an app is picked. A failed refresh keeps serving the older copy (marked stale).
 */
export class FeedCache {
  private readonly o: Required<Omit<FeedCacheOptions, 'fetchImpl' | 'now'>> & { fetchImpl: typeof fetch; now: () => number };
  private mem: LoadedFeed | null = null;
  private inflight: Promise<LoadedFeed> | null = null;

  constructor(opts: FeedCacheOptions) {
    this.o = {
      dir: opts.dir ?? appSourcesDir(),
      ttlMs: opts.ttlMs ?? 12 * 3600_000,
      maxBytes: opts.maxBytes ?? 64 * 1024 * 1024,
      timeoutMs: opts.timeoutMs ?? 60_000,
      fetchImpl: opts.fetchImpl ?? fetch,
      now: opts.now ?? Date.now,
      url: opts.url,
      name: opts.name,
    };
    if (!/^https:\/\/[A-Za-z0-9.-]+\//.test(opts.url)) throw new Error('the feed address must be a plain https URL');
  }

  private file(ext: string): string { return path.join(this.o.dir, `${this.o.name}.${ext}`); }

  private readDisk(): LoadedFeed | null {
    try {
      const meta = JSON.parse(fs.readFileSync(this.file('meta.json'), 'utf8')) as Meta;
      const parsed = JSON.parse(fs.readFileSync(this.file('summary.json'), 'utf8')) as ParsedFeed;
      if (!Array.isArray(parsed.apps) || !fs.existsSync(this.file('json'))) return null;
      return { ...parsed, rawPath: this.file('json'), fetchedAt: Number(meta.fetchedAt) || 0, stale: false };
    } catch { return null; }
  }

  private fresh(f: LoadedFeed | null): f is LoadedFeed { return !!f && this.o.now() - f.fetchedAt < this.o.ttlMs; }

  /** The feed, fetched when there is no fresh copy. `force` skips the freshness check. */
  async load(force = false): Promise<LoadedFeed> {
    if (!force && this.fresh(this.mem)) return this.mem;
    if (this.inflight) return this.inflight;
    this.inflight = this.refresh(force).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async refresh(force: boolean): Promise<LoadedFeed> {
    const disk = this.mem ?? this.readDisk();
    if (!force && this.fresh(disk)) { this.mem = disk; return disk; }
    try {
      const next = await this.download(disk);
      this.mem = next;
      return next;
    } catch (e) {
      if (disk) { this.mem = { ...disk, stale: true }; return this.mem; }
      throw e;
    }
  }

  private async download(prev: LoadedFeed | null): Promise<LoadedFeed> {
    let oldMeta: Meta | null = null;
    try { oldMeta = JSON.parse(fs.readFileSync(this.file('meta.json'), 'utf8')) as Meta; } catch { /* first fetch */ }
    const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'bosun-app-sources' };
    if (prev && oldMeta?.etag) headers['if-none-match'] = oldMeta.etag;
    else if (prev && oldMeta?.lastModified) headers['if-modified-since'] = oldMeta.lastModified;
    const res = await this.o.fetchImpl(this.o.url, { headers, redirect: 'follow', signal: AbortSignal.timeout(this.o.timeoutMs) });
    if (res.status === 304 && prev) {
      const touched: Meta = { fetchedAt: this.o.now(), etag: oldMeta?.etag ?? '', lastModified: oldMeta?.lastModified ?? '' };
      fs.writeFileSync(this.file('meta.json'), JSON.stringify(touched));
      return { ...prev, fetchedAt: touched.fetchedAt, stale: false };
    }
    if (!res.ok) throw new Error(`the feed answered ${res.status}`);
    const declared = Number(res.headers.get('content-length'));
    if (declared > this.o.maxBytes) throw new Error('the feed is larger than the limit');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > this.o.maxBytes) throw new Error('the feed is larger than the limit');
    let json: unknown;
    try { json = JSON.parse(buf.toString('utf8')); } catch { throw new Error('the feed is not valid JSON'); }
    const parsed = parseFeed(json);
    if (parsed.apps.length === 0) throw new Error('the feed lists no apps');
    fs.mkdirSync(this.o.dir, { recursive: true });
    const tmp = (ext: string) => `${this.file(ext)}.${process.pid}.tmp`;
    const meta: Meta = { fetchedAt: this.o.now(), etag: res.headers.get('etag') ?? '', lastModified: res.headers.get('last-modified') ?? '' };
    fs.writeFileSync(tmp('json'), buf);
    fs.writeFileSync(tmp('summary.json'), JSON.stringify(parsed));
    fs.renameSync(tmp('json'), this.file('json'));
    fs.renameSync(tmp('summary.json'), this.file('summary.json'));
    fs.writeFileSync(this.file('meta.json'), JSON.stringify(meta));
    return { ...parsed, rawPath: this.file('json'), fetchedAt: meta.fetchedAt, stale: false };
  }
}
