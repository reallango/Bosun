/**
 * The bug/feature report is a GitHub issue URL built in the browser: no token, no server call. Keep the repository
 * here (there is no Bosun repository setting; the updater stores a container image, not an issue tracker) so the
 * dialog and the tests agree on one place.
 */
export const BOSUN_ISSUES_REPO = 'reallango/Bosun';

export type IssueType = 'bug' | 'feature';

export const ISSUE_LABELS: Record<IssueType, string> = {
  bug: 'bug',
  feature: 'enhancement',
};

export const MAX_ISSUE_URL_LENGTH = 7800;
export const MAX_ISSUE_TITLE_LENGTH = 256;

const TRUNCATED_NOTE = '\n\n_Description shortened to fit GitHub\'s URL length limit._';

export interface IssueInput {
  type: IssueType;
  title: string;
  description: string;
  /** The system-details text, when the person chose to include it. */
  details?: string | null;
  repo?: string;
}

export interface SystemDetailsInput {
  version?: string | null;
  commit?: string | null;
  channel?: string | null;
  widgetApiLevel?: number | null;
  pathname: string;
  userAgent?: string | null;
  viewport?: { width: number; height: number } | null;
  theme?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID = /^[0-9a-f]{8,}$/i;
const NUMBER_ID = /^\d+$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const EMAIL = /^[^@\s]+@[^@\s]+$/;
const DYNAMIC_PARENTS = new Set(['servers', 'dashboards', 'widgets', 'stats', 'users']);

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function isDynamicValue(parts: string[], index: number): boolean {
  const value = safeDecode(parts[index]);
  const parent = parts[index - 1];
  // /settings/servers/new is a page, not a server id.
  if (parent === 'servers' && parts[index - 2] === 'settings' && value === 'new') return false;
  if (parent && DYNAMIC_PARENTS.has(parent)) return true;
  return UUID.test(value) || HEX_ID.test(value) || NUMBER_ID.test(value) || IPV4.test(value) || EMAIL.test(value);
}

/**
 * The current page for the issue body: no query string, fragment, host, or private path value. Known dynamic routes
 * (server, dashboard, widget and stats ids) become `<id>`; obvious ids elsewhere become `<id>` too.
 */
export function sanitizePath(input: string): string {
  let raw = String(input || '').trim();
  if (!raw) return '/';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.startsWith('//')) {
    try { raw = new URL(raw, 'https://bosun.invalid').pathname; } catch { /* keep the raw value */ }
  }
  raw = raw.split(/[?#]/, 1)[0] || '/';
  const parts = raw.split('/');
  const clean = parts.map((part, index) => (part && isDynamicValue(parts, index) ? '<id>' : part));
  const path = clean.join('/');
  return path.startsWith('/') ? path : `/${path}`;
}

/** Browser and operating system names from the user agent, with versions when the browser exposes them. */
export function describeUserAgent(userAgent: string | null | undefined): { browser: string; os: string } {
  const ua = String(userAgent || '');
  const version = (re: RegExp) => re.exec(ua)?.[1];
  const edge = version(/Edg(?:iOS|A)?\/([\d.]+)/);
  const opera = version(/OPR\/([\d.]+)/);
  const chrome = version(/CriOS\/([\d.]+)/) || version(/Chrome\/([\d.]+)/);
  const firefox = version(/FxiOS\/([\d.]+)/) || version(/Firefox\/([\d.]+)/);
  const safari = version(/Version\/([\d.]+).*Safari/);
  const browser = edge ? `Edge ${edge}`
    : opera ? `Opera ${opera}`
      : chrome ? `Chrome ${chrome}`
        : firefox ? `Firefox ${firefox}`
          : safari ? `Safari ${safari}`
            : 'Unknown browser';
  const os =
    /Android/.test(ua) ? 'Android'
      : /(iPhone|iPad|iPod)/.test(ua) ? 'iOS'
        : /CrOS/.test(ua) ? 'ChromeOS'
          : /Windows/.test(ua) ? 'Windows'
            : /Mac OS X/.test(ua) ? 'macOS'
              : /Linux/.test(ua) ? 'Linux'
                : 'Unknown OS';
  return { browser, os };
}

/** The exact text the dialog previews and appends to the issue body. */
export function systemDetails(input: SystemDetailsInput): string {
  const { browser, os } = describeUserAgent(input.userAgent);
  const viewport = input.viewport ? `${input.viewport.width}\u00d7${input.viewport.height}` : 'unknown';
  return [
    `Bosun version: ${input.version || 'unknown'}`,
    `Commit: ${input.commit || 'unknown'}`,
    `Channel: ${input.channel || 'unknown'}`,
    `Widget API level: ${input.widgetApiLevel ?? 'unknown'}`,
    `Page: ${sanitizePath(input.pathname)}`,
    `Browser: ${browser}`,
    `OS: ${os}`,
    `Viewport: ${viewport}`,
    `Theme: ${input.theme || 'unknown'}`,
  ].join('\n');
}

function issueBody(description: string, details?: string | null): string {
  const parts = [`## Description\n\n${description.trim() || '_No description provided._'}`];
  if (details?.trim()) parts.push(`## System details\n\n\`\`\`\n${details.trim()}\n\`\`\``);
  return parts.join('\n\n');
}

function issueUrl(repo: string, title: string, body: string, type: IssueType): string {
  const url = new URL(`https://github.com/${repo}/issues/new`);
  url.searchParams.set('title', title);
  url.searchParams.set('body', body);
  url.searchParams.set('labels', ISSUE_LABELS[type]);
  return url.toString();
}

/**
 * A GitHub new-issue URL. The description is shortened, with a visible note, when the encoded URL would exceed
 * GitHub's roughly 8k-character limit; the title is capped at GitHub's own title limit.
 */
export function buildIssueUrl(input: IssueInput): string {
  const repo = input.repo || BOSUN_ISSUES_REPO;
  const rawTitle = input.title.trim() || 'Issue';
  const title = rawTitle.length > MAX_ISSUE_TITLE_LENGTH
    ? `${rawTitle.slice(0, MAX_ISSUE_TITLE_LENGTH - 1)}\u2026`
    : rawTitle;
  const description = input.description;
  const details = input.details;
  const full = issueUrl(repo, title, issueBody(description, details), input.type);
  if (full.length <= MAX_ISSUE_URL_LENGTH) return full;

  let low = 0;
  let high = description.length;
  let best = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = issueUrl(
      repo,
      title,
      issueBody(`${description.slice(0, middle).trimEnd()}${TRUNCATED_NOTE}`, details),
      input.type,
    );
    if (candidate.length <= MAX_ISSUE_URL_LENGTH) {
      best = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return issueUrl(
    repo,
    title,
    issueBody(`${description.slice(0, best).trimEnd()}${TRUNCATED_NOTE}`, details),
    input.type,
  );
}
