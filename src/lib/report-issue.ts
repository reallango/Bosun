/**
 * The bug/feature report is a GitHub issue URL built in the browser: no token, no server call. Keep the repository
 * here (there is no Bosun repository setting; the updater stores a container image, not an issue tracker) so the
 * dialog and the tests agree on one place.
 */
import type { DiagnosticsReport } from '@/lib/diagnostics/types';

export const BOSUN_ISSUES_REPO = 'reallango/Bosun';

export type IssueType = 'bug' | 'feature';

export const ISSUE_LABELS: Record<IssueType, string> = {
  bug: 'bug',
  feature: 'enhancement',
};

export const MAX_ISSUE_URL_LENGTH = 7800;
export const MAX_ISSUE_TITLE_LENGTH = 256;

const TRUNCATED_NOTE = '\n\n_Description shortened to fit GitHub\'s URL length limit._';
const PASTE_NOTE = '\n\n_The full diagnostics did not fit in this link. In Bosun, use **Copy full details** and paste them below._';

export interface IssueInput {
  type: IssueType;
  title: string;
  description: string;
  /** The system-details text, when the person chose to include it. */
  details?: string | null;
  /** A short version of the details, used when the full ones would make the URL too long. */
  compactDetails?: string | null;
  repo?: string;
}

/** One widget the current page shows: its type, package version and saved look (never its title). */
export interface PageWidgetInput {
  type: string;
  version?: string | null;
  look?: string | null;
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
  /** The server-side diagnostics from GET /api/diagnostics/report, when it loaded. */
  diagnostics?: DiagnosticsReport | null;
  /** Widgets on the page; a version from `diagnostics.pageWidgets` fills one that is missing. */
  pageWidgets?: PageWidgetInput[] | null;
  /** The browser's collected errors, already scrubbed. */
  browserErrors?: string[] | null;
}

export interface DetailsSection {
  title: string;
  lines: string[];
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

function formatUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function pageWidgetLines(input: SystemDetailsInput): string[] {
  const versions = new Map((input.diagnostics?.pageWidgets ?? []).map(w => [w.type, w.version]));
  const entries: PageWidgetInput[] = input.pageWidgets
    ?? (input.diagnostics?.pageWidgets ?? []).map(w => ({ type: w.type, version: w.version, look: null }));
  return entries.map(w => {
    const version = String(w.version ?? versions.get(w.type) ?? '').trim();
    const look = String(w.look ?? '').trim();
    const suffix = [version, look ? `look: ${look}` : ''].filter(Boolean).join(', ');
    return `${w.type}${suffix ? ` (${suffix})` : ''}`;
  });
}

/**
 * The report's groups. The dialog renders these; `systemDetails` joins them into the issue text. Every line is safe
 * to publish: the server-side values are versions and counts, and free-form errors were scrubbed before they arrived.
 */
export function detailSections(input: SystemDetailsInput): DetailsSection[] {
  const d = input.diagnostics;
  const bosun = d?.bosun;
  const { browser, os } = describeUserAgent(input.userAgent);
  const viewport = input.viewport ? `${input.viewport.width}\u00d7${input.viewport.height}` : 'unknown';
  const sections: DetailsSection[] = [];

  const bosunLines = [
    `Bosun version: ${bosun?.version ?? input.version ?? 'unknown'}`,
    `Commit: ${bosun?.commit ?? input.commit ?? 'unknown'}`,
    `Channel: ${bosun?.channel ?? input.channel ?? 'unknown'}`,
    `Widget API level: ${bosun?.widgetApiLevel ?? input.widgetApiLevel ?? 'unknown'}`,
  ];
  if (bosun) {
    bosunLines.push(
      `Image tag: ${bosun.imageTag}`,
      `Node.js: ${bosun.nodeVersion}`,
      `Platform: ${bosun.platform}/${bosun.arch}`,
      `Database schema: ${bosun.schemaVersion}`,
      `Uptime: ${formatUptime(bosun.uptimeSec)}`,
    );
  }
  sections.push({ title: 'Bosun', lines: bosunLines });

  if (d?.cluster) {
    const cluster = d.cluster;
    sections.push({
      title: 'Cluster',
      lines: [
        `Nodes: ${cluster.nodeCount}`,
        `This node is leader: ${cluster.leader ? 'yes' : 'no'}`,
        ...cluster.nodes.map(n => `${n.label}: ${n.version}, commit ${n.commit}, widget API ${n.apiLevel ?? 'unknown'}`),
        `Mixed versions: ${cluster.mixedVersions ? 'yes' : 'no'}`,
        `Update in progress: ${cluster.update ? `${cluster.update.kind} ${cluster.update.from ?? 'unknown'} \u2192 ${cluster.update.to}` : 'no'}`,
      ],
    });
  }

  if (d?.servers) {
    const servers = d.servers;
    sections.push({
      title: 'Servers',
      lines: [
        `Total: ${servers.total} (online ${servers.online}, offline ${servers.offline})`,
        `Platforms: Linux ${servers.linux}, Windows ${servers.windows}`,
        `Operating systems: ${servers.os.map(o => `${o.label} \u00d7${o.count}`).join(', ') || 'none'}`,
        `Docker hosts: ${servers.dockerHosts}`,
      ],
    });
  }

  if (d?.widgets) {
    const widgets = d.widgets;
    sections.push({
      title: 'Widgets',
      lines: [
        `Installed: ${widgets.packages.map(p => `${p.id} ${p.version} (${p.source})`).join(', ') || 'none'}`,
        `Repository: ${widgets.repository}`,
        `Channel: ${widgets.channel}`,
        `Blocked by API level: ${widgets.blocked.join(', ') || 'none'}`,
      ],
    });
  }

  const widgetsOnPage = pageWidgetLines(input);
  sections.push({
    title: 'This page',
    lines: [
      `Page: ${sanitizePath(input.pathname)}`,
      ...(widgetsOnPage.length ? [`Widgets: ${widgetsOnPage.join(', ')}`] : []),
    ],
  });

  sections.push({
    title: 'Client',
    lines: [
      `Browser: ${browser}`,
      `OS: ${os}`,
      `Viewport: ${viewport}`,
      `Theme: ${input.theme || 'unknown'}`,
    ],
  });

  if (d?.serverErrors?.length) {
    sections.push({ title: 'Recent server errors', lines: d.serverErrors.slice(-10) });
  }
  if (input.browserErrors?.length) {
    sections.push({ title: 'Recent browser errors', lines: input.browserErrors.slice(-10) });
  }
  return sections;
}

/** The exact text the dialog previews and appends to the issue body. */
export function systemDetails(input: SystemDetailsInput): string {
  return detailSections(input).map(section => `[${section.title}]\n${section.lines.join('\n')}`).join('\n\n');
}

/** A short version of the details for a URL that cannot carry the whole report. */
export function compactSystemDetails(input: SystemDetailsInput): string {
  const d = input.diagnostics;
  const bosun = d?.bosun;
  const { browser, os } = describeUserAgent(input.userAgent);
  const lines = [
    `Bosun ${bosun?.version ?? input.version ?? 'unknown'} (${bosun?.commit ?? input.commit ?? 'unknown'}), channel ${bosun?.channel ?? input.channel ?? 'unknown'}, widget API ${bosun?.widgetApiLevel ?? input.widgetApiLevel ?? 'unknown'}`,
    `Page: ${sanitizePath(input.pathname)}`,
    `Browser: ${browser}, OS: ${os}`,
  ];
  if (d?.cluster) {
    lines.push(`Cluster: ${d.cluster.nodeCount} node(s), ${d.cluster.mixedVersions ? 'mixed versions' : 'same version'}${d.cluster.update ? ', update in progress' : ''}`);
  }
  if (d?.servers) {
    lines.push(`Servers: ${d.servers.total} (${d.servers.online} online, ${d.servers.offline} offline), ${d.servers.dockerHosts} Docker host(s)`);
  }
  if (d?.widgets) {
    lines.push(`Widgets: ${d.widgets.packages.length} package(s), repository ${d.widgets.repository}, channel ${d.widgets.channel}`);
  }
  const onPage = pageWidgetLines(input);
  if (onPage.length) lines.push(`Widgets on page: ${onPage.join(', ')}`);
  const errors = (d?.serverErrors?.length ?? 0) + (input.browserErrors?.length ?? 0);
  if (errors) lines.push(`Errors: ${errors} captured (full details copied separately)`);
  return lines.join('\n');
}

function issueBody(description: string, details?: string | null, note?: string | null): string {
  const parts = [`## Description\n\n${description.trim() || '_No description provided._'}`];
  if (details?.trim()) parts.push(`## System details\n\n\`\`\`\n${details.trim()}\n\`\`\``);
  if (note) parts.push(note.trim());
  return parts.join('\n\n');
}

function issueUrl(repo: string, title: string, body: string, type: IssueType): string {
  const url = new URL(`https://github.com/${repo}/issues/new`);
  url.searchParams.set('title', title);
  url.searchParams.set('body', body);
  url.searchParams.set('labels', ISSUE_LABELS[type]);
  return url.toString();
}

/** The longest description (with a visible note when shortened) that keeps this URL under the limit, or null. */
function fitDescription(
  repo: string, title: string, description: string, details: string | null | undefined, type: IssueType, note?: string | null,
): string | null {
  const body = (length: number) => {
    const text = length >= description.length
      ? description
      : `${description.slice(0, length).trimEnd()}${TRUNCATED_NOTE}`;
    return issueBody(text, details, note);
  };
  let low = 0;
  let high = description.length;
  let best = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (issueUrl(repo, title, body(middle), type).length <= MAX_ISSUE_URL_LENGTH) {
      best = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best < 0 ? null : issueUrl(repo, title, body(best), type);
}

/**
 * A GitHub new-issue URL. The description is shortened, with a visible note, when the encoded URL would exceed
 * GitHub's roughly 8k-character limit; the title is capped at GitHub's own title limit. When even that is not enough
 * for the full details, a compact summary goes in the URL and the body asks the reporter to paste the full details.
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

  const shortened = fitDescription(repo, title, description, details, input.type);
  if (shortened) return shortened;

  const compact = input.compactDetails?.trim();
  if (compact) {
    const withCompact = fitDescription(repo, title, description, compact, input.type, PASTE_NOTE);
    if (withCompact) return withCompact;
    return issueUrl(repo, title, issueBody('', compact, PASTE_NOTE), input.type);
  }
  return issueUrl(repo, title, issueBody('', null, TRUNCATED_NOTE), input.type);
}
