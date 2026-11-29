/** Validation and parsing for widget repositories. Pure, so the settings page can preview a file before saving. */

export interface RepositoryInput {
  name: string;
  /** owner/name on github.com */
  repo: string;
  path: string;
  stableRef: string;
  devRef: string;
}

export const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const SAFE_PATH_RE = /^(?!\/)(?!.*\.\.)(?!.*\/$)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SAFE_REF_RE = /^(?!\/)(?!.*\.\.)(?!.*\/$)[A-Za-z0-9._/-]{1,100}$/;
const NAME_RE = /^[^\u0000-\u001f]{1,80}$/;

export function validateRepo(repo: string): string | null {
  return REPO_RE.test(repo) ? null : 'GitHub repository must be owner/name (letters, numbers, dots, dashes and underscores)';
}
export function validatePath(path: string): string | null {
  return SAFE_PATH_RE.test(path) && path.length <= 200 ? null : 'Path must be relative, with no ".." and no leading or trailing slash';
}
export function validateRef(ref: string): string | null {
  return SAFE_REF_RE.test(ref) ? null : 'Branch must be 1-100 safe characters, with no ".." and no leading or trailing slash';
}
export function validateName(name: string): string | null {
  return NAME_RE.test(name) ? null : 'Name must be 1-80 characters';
}

/** Accept owner/name or a github.com URL (with or without scheme and a trailing .git). */
export function parseGithubRepo(input: string): string | null {
  let value = input.trim();
  if (!value) return null;
  if (/^(?:https?:\/\/)?(?:www\.)?github\.com\//i.test(value)) {
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    try {
      const url = new URL(value);
      if (url.hostname.toLowerCase() !== 'github.com' && url.hostname.toLowerCase() !== 'www.github.com') return null;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length !== 2) return null;
      const repo = `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`;
      return REPO_RE.test(repo) ? repo : null;
    } catch {
      return null;
    }
  }
  return REPO_RE.test(value) ? value : null;
}

/** Validate one manual form or parsed file row. Throws nothing; returns the normalized row or an error. */
export function normalizeRepositoryInput(input: Partial<RepositoryInput>): { ok: true; value: RepositoryInput } | { ok: false; error: string } {
  const repo = parseGithubRepo(String(input.repo ?? ''));
  if (!repo) return { ok: false, error: 'GitHub repository must be owner/name or a github.com URL' };
  const name = String(input.name ?? '').trim() || repo;
  const path = String(input.path ?? '').trim() || 'widgets';
  const stableRef = String(input.stableRef ?? '').trim() || 'main';
  const devRef = String(input.devRef ?? '').trim() || 'dev';
  for (const error of [validateName(name), validatePath(path), validateRef(stableRef), validateRef(devRef)]) {
    if (error) return { ok: false, error };
  }
  return { ok: true, value: { name, repo, path, stableRef, devRef } };
}

export interface RepositoryFilePreview {
  rows: RepositoryInput[];
  errors: { line: number; text: string; error: string }[];
}

/**
 * One repository per line: `[name =] owner/name-or-github-URL [path] [stable-branch] [dev-branch]`.
 * Blank lines and lines whose first non-space character is # are ignored. Repeated repositories are errors.
 */
export function parseRepositoryFile(text: string): RepositoryFilePreview {
  const rows: RepositoryInput[] = [];
  const errors: RepositoryFilePreview['errors'] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim();
    if (!text || text.startsWith('#')) continue;
    const eq = text.indexOf('=');
    const name = eq >= 0 ? text.slice(0, eq).trim() : '';
    const rest = (eq >= 0 ? text.slice(eq + 1) : text).trim().split(/\s+/).filter(Boolean);
    if (!rest.length) { errors.push({ line: i + 1, text, error: 'missing repository' }); continue; }
    if (rest.length > 4) { errors.push({ line: i + 1, text, error: 'too many fields (expected repository, then optional path, stable branch and dev branch)' }); continue; }
    const parsed = normalizeRepositoryInput({
      name: name || undefined, repo: rest[0], path: rest[1], stableRef: rest[2], devRef: rest[3],
    });
    if (!parsed.ok) { errors.push({ line: i + 1, text, error: parsed.error }); continue; }
    if (seen.has(parsed.value.repo)) { errors.push({ line: i + 1, text, error: `duplicate repository ${parsed.value.repo}` }); continue; }
    seen.add(parsed.value.repo);
    rows.push(parsed.value);
  }
  return { rows, errors };
}
