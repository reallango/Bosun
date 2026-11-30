/**
 * Where widget packages are listed from: one folder of one public GitHub repository, on the branch chosen in the
 * settings. The repository, folder and branch are validated by the caller (see repository-input.ts), only github.com
 * is contacted, and every package is validated exactly like an uploaded one before it is offered or installed.
 */
import crypto from 'crypto';
import { validateManifest, validateFiles, manifestToJson, previewManifest, previewPackageManifest, MAX_FILES, type PackageManifest, type PackageFiles } from '@/lib/widgets/package-manifest';
import { apiLevelProblem, requiredApiLevel } from '@/lib/widgets/api-level';
import { reservedPackageNames } from '@/lib/widgets/system-packages';
import { validateRef } from '@/lib/widgets/repository-input';
import { DEFAULT_SOURCE_REPOSITORY, type SourceRepository } from '@/lib/widgets/repositories';

export const ALLOWED_REFS = ['main', 'dev'] as const;
export type SourceRef = string;
export const DEFAULT_REF: SourceRef = 'main';

const MAX_PACKAGES = 100;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string>;
}>;

export interface RemoteEntry {
  id: string;
  manifest: PackageManifest;
  /** The widget API level the manifest requires (1 when it names none). */
  requiresApi: number;
  /** False when this Bosun's widget API level is too low for the package; it is still listed so the admin sees why. */
  installable: boolean;
  /** The message to show when `installable` is false. */
  blockedReason: string | null;
}

export interface RemoteListing {
  ref: SourceRef;
  packages: RemoteEntry[];
  /** Folders that were skipped, with the reason (invalid manifest, wrong id, ...). */
  skipped: { dir: string; error: string }[];
}

export class SourceError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export function isAllowedRef(v: unknown): v is SourceRef {
  return typeof v === 'string' && (ALLOWED_REFS as readonly string[]).includes(v);
}

/** A branch name a repository can be read from: no "..", no leading slash, no unsafe characters. */
export function isSafeRef(v: unknown): v is string {
  return typeof v === 'string' && validateRef(v) === null;
}

async function getText(f: FetchLike, url: string): Promise<string> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await f(url, { headers: { 'User-Agent': 'bosun-widget-packages', Accept: 'application/vnd.github+json' }, signal: ctl.signal });
    if (!res.ok) {
      if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') throw new SourceError('GitHub rate limit reached; try again later', 429);
      throw new SourceError(res.status === 404 ? 'Not found on GitHub (is the folder on this branch?)' : `GitHub answered ${res.status}`, res.status === 404 ? 404 : 502);
    }
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new SourceError('GitHub response is too large');
    return text;
  } catch (err) {
    if (err instanceof SourceError) throw err;
    throw new SourceError(`Could not reach GitHub: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(t);
  }
}

const apiUrl = (source: SourceRepository, ref: string, path: string) => `https://api.github.com/repos/${source.repo}/contents/${path}?ref=${encodeURIComponent(ref)}`;
const rawUrl = (source: SourceRepository, ref: string, path: string) => `https://raw.githubusercontent.com/${source.repo}/${encodeURIComponent(ref)}/${path}`;

interface DirEntry { name: string; type: string; path: string }

async function listDir(f: FetchLike, source: SourceRepository, ref: string, path: string): Promise<DirEntry[]> {
  let json: unknown;
  try { json = JSON.parse(await getText(f, apiUrl(source, ref, path))); } catch (err) {
    if (err instanceof SourceError) throw err;
    throw new SourceError('GitHub returned something unexpected');
  }
  if (!Array.isArray(json)) throw new SourceError('GitHub returned something unexpected');
  return json
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    .map(e => ({ name: String(e.name), type: String(e.type), path: String(e.path) }));
}

function parseJson(text: string): { ok: true; raw: unknown } | { ok: false; error: string } {
  try { return { ok: true, raw: JSON.parse(text) }; } catch { return { ok: false, error: 'manifest.json is not valid JSON' }; }
}

function parseManifest(raw: unknown, dir: string): { ok: true; manifest: PackageManifest } | { ok: false; error: string } {
  const { types, ids } = reservedPackageNames();
  const v = validateManifest(raw, { reservedTypes: types, reservedIds: ids });
  if (!v.ok) return { ok: false, error: v.error };
  if (v.value.id !== dir) return { ok: false, error: `the manifest id "${v.value.id}" must match its folder name "${dir}"` };
  return { ok: true, manifest: v.value };
}

/** The valid packages in the repository's folder on a branch. Invalid ones are reported in `skipped`, not offered. */
export async function listRemotePackages(
  ref: SourceRef, f: FetchLike = fetch as unknown as FetchLike, source: SourceRepository = DEFAULT_SOURCE_REPOSITORY,
): Promise<RemoteListing> {
  let entries: DirEntry[];
  try {
    entries = await listDir(f, source, ref, source.path);
  } catch (err) {
    // No package folder on this branch yet is an empty list, not an error.
    if (err instanceof SourceError && err.status === 404) return { ref, packages: [], skipped: [] };
    throw err;
  }
  const dirs = entries.filter(e => e.type === 'dir' && /^[a-z][a-z0-9_]{1,39}$/.test(e.name)).slice(0, MAX_PACKAGES);
  const packages: RemoteEntry[] = [];
  const skipped: { dir: string; error: string }[] = [];
  await Promise.all(dirs.map(async d => {
    try {
      const json = parseJson(await getText(f, rawUrl(source, ref, `${source.path}/${d.name}/manifest.json`)));
      if (!json.ok) { skipped.push({ dir: d.name, error: json.error }); return; }
      // Check the API level before validation: a package for a newer Bosun may use keys this one does not know.
      const preview = previewManifest(json.raw);
      const blockedReason = apiLevelProblem({ api: preview.requiresApi });
      if (blockedReason) {
        packages.push({
          id: d.name, manifest: previewPackageManifest(json.raw, d.name),
          requiresApi: preview.requiresApi, installable: false, blockedReason,
        });
        return;
      }
      const parsed = parseManifest(json.raw, d.name);
      if (parsed.ok) {
        packages.push({
          id: d.name, manifest: parsed.manifest, requiresApi: requiredApiLevel(parsed.manifest.requires),
          installable: true, blockedReason: null,
        });
      } else skipped.push({ dir: d.name, error: parsed.error });
    } catch (err) {
      skipped.push({ dir: d.name, error: err instanceof Error ? err.message : String(err) });
    }
  }));
  packages.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  return { ref, packages, skipped };
}

/** Download one package (manifest and its text files) from a branch, validated. */
export async function fetchRemotePackage(
  ref: SourceRef, id: string, f: FetchLike = fetch as unknown as FetchLike, source: SourceRepository = DEFAULT_SOURCE_REPOSITORY,
): Promise<{ manifest: PackageManifest; files: PackageFiles }> {
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(id)) throw new SourceError('Invalid package id', 400);
  const base = `${source.path}/${id}`;
  const json = parseJson(await getText(f, rawUrl(source, ref, `${base}/manifest.json`)));
  if (!json.ok) throw new SourceError(`Package "${id}" is not valid: ${json.error}`, 422);
  const preview = previewManifest(json.raw);
  const previewProblem = apiLevelProblem({ api: preview.requiresApi });
  if (previewProblem) throw new SourceError(previewProblem, 422);
  const parsed = parseManifest(json.raw, id);
  if (!parsed.ok) throw new SourceError(`Package "${id}" is not valid: ${parsed.error}`, 422);

  // Other files in the folder (at most two levels deep), text only.
  const found: string[] = [];
  const walk = async (path: string, depth: number) => {
    for (const e of await listDir(f, source, ref, path)) {
      if (e.type === 'dir' && depth < 2) await walk(e.path, depth + 1);
      else if (e.type === 'file') found.push(e.path.slice(base.length + 1));
      if (found.length > MAX_FILES + 1) throw new SourceError('Package has too many files', 422);
    }
  };
  await walk(base, 0);
  const files: Record<string, string> = {};
  for (const rel of found.filter(p => p !== 'manifest.json')) {
    files[rel] = await getText(f, rawUrl(source, ref, `${base}/${rel}`));
  }
  const checked = validateFiles(files);
  if (!checked.ok) throw new SourceError(`Package "${id}" is not valid: ${checked.error}`, 422);
  return { manifest: parsed.manifest, files: checked.value };
}

/** Short in-memory cache so the page does not spend the (unauthenticated) GitHub rate limit on every visit. */
const LISTING_TTL_MS = 5 * 60 * 1000;
const g = globalThis as unknown as { __bosunPkgListing?: Map<string, { at: number; listing: RemoteListing }> };
const listingCache = g.__bosunPkgListing ?? (g.__bosunPkgListing = new Map());

export async function listRemotePackagesCached(
  ref: SourceRef, force = false, source: SourceRepository = DEFAULT_SOURCE_REPOSITORY,
): Promise<RemoteListing> {
  const key = `${source.repo}:${source.path}:${ref}`;
  const hit = listingCache.get(key);
  if (!force && hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.listing;
  const listing = await listRemotePackages(ref, undefined, source);
  listingCache.set(key, { at: Date.now(), listing });
  return listing;
}

/**
 * A stable fingerprint of a (validated) manifest: what the admin reviews in the list of available packages. The install
 * request carries it back, so a package that changed on the branch after the review is refused instead of installed.
 */
export function manifestHashOf(manifest: PackageManifest): string {
  return crypto.createHash('sha256').update(JSON.stringify(manifestToJson(manifest))).digest('hex');
}
