/**
 * The review an admin sees before an OS package is imported: every file with its size and SHA-256, the script
 * files highlighted, and the warnings about what the import replaces. Pure except for the signed review token,
 * which binds the confirmation to exactly the bytes that were reviewed.
 */
import crypto from 'crypto';
import { getAuthSecret } from '@/lib/secrets';
import type { OsManifest } from './adapter';

export interface OsReviewFile { name: string; size: number; sha256: string }
export interface OsReviewScript extends OsReviewFile { reason: string }

export interface OsImportReview {
  id: string;
  name: string;
  version: string;
  family: string;
  requiresApi: number;
  installedVersion: string | null;
  files: OsReviewFile[];
  scripts: OsReviewScript[];
  warnings: string[];
}

const SCRIPT_EXTENSIONS = ['.sh', '.bash', '.zsh', '.ps1', '.py'];

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The files the manifest names as probes (phase 4 moves the collection scripts into them). */
function referencedFiles(manifest: OsManifest): string[] {
  const out = new Set<string>();
  for (const tier of manifest.collector?.tiers ?? []) {
    for (const probe of tier.probes ?? []) out.add(probe);
  }
  return Array.from(out);
}

/**
 * Describe an uploaded package for the review screen. `installedVersion` is the version already in `os_packages`
 * for this id, or null.
 */
export function buildOsImportReview(
  manifest: OsManifest,
  files: Record<string, string>,
  opts: { installedVersion?: string | null; source?: string } = {},
): OsImportReview {
  const fileList: OsReviewFile[] = Object.keys(files).sort().map(name => ({
    name, size: Buffer.byteLength(files[name], 'utf8'), sha256: sha256(files[name]),
  }));
  const byName = new Map(fileList.map(f => [f.name, f]));

  const scripts: OsReviewScript[] = [];
  const seen = new Set<string>();
  const addScript = (name: string, reason: string) => {
    const file = byName.get(name);
    if (!file || seen.has(name)) return;
    seen.add(name);
    scripts.push({ ...file, reason });
  };
  for (const name of referencedFiles(manifest)) addScript(name, 'Named by a collector probe');
  for (const file of fileList) {
    if (SCRIPT_EXTENSIONS.some(ext => file.name.toLowerCase().endsWith(ext))) addScript(file.name, 'Script file');
  }

  const warnings: string[] = [];
  const installedVersion = opts.installedVersion ?? null;
  if (installedVersion) {
    warnings.push(`Replaces the installed ${manifest.id} ${installedVersion} with ${manifest.version}.`);
    if (installedVersion !== manifest.version) warnings.push(`Version change: ${installedVersion} -> ${manifest.version}.`);
  }
  const normalizer = (manifest.collector as { normalizer?: unknown } | undefined)?.normalizer;
  if (typeof normalizer === 'string') {
    if (opts.source && opts.source !== 'bundled' && normalizer !== 'canonical') {
      warnings.push(`An imported package may only use the "canonical" normalizer (this one names "${normalizer}").`);
    } else {
      warnings.push(`Uses the "${normalizer}" normalizer.`);
    }
  }

  return {
    id: manifest.id, name: manifest.name, version: manifest.version, family: manifest.family,
    requiresApi: manifest.requires?.api ?? 1, installedVersion, files: fileList, scripts, warnings,
  };
}

export interface OsReviewTokenPayload {
  id: string;
  version: string;
  /** SHA-256 of the reviewed zip. */
  hash: string;
  exp: number;
}

const TOKEN_TTL_MS = 15 * 60 * 1000;

function sign(body: string): string {
  return crypto.createHmac('sha256', getAuthSecret() || 'fallback-secret-change-me').update(body).digest('base64url');
}

/** A signed token that says which package version and bytes were reviewed. */
export function createReviewToken(payload: Omit<OsReviewTokenPayload, 'exp'>, ttlMs = TOKEN_TTL_MS): string {
  const full: OsReviewTokenPayload = { ...payload, exp: Date.now() + ttlMs };
  const body = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  return `${body}.${sign(body)}`;
}

/** The reviewed payload, or null when the token is malformed, forged or expired. */
export function verifyReviewToken(token: string | null | undefined): OsReviewTokenPayload | null {
  if (!token || !token.includes('.')) return null;
  const [body, signature] = token.split('.', 2);
  const expected = sign(body);
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as OsReviewTokenPayload;
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.hash !== 'string' || typeof parsed.exp !== 'number') return null;
    if (parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** SHA-256 of a zip buffer, the value the review token binds to. */
export function zipHash(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
