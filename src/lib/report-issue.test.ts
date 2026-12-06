import { describe, expect, it } from 'vitest';
import {
  BOSUN_ISSUES_REPO, MAX_ISSUE_URL_LENGTH, buildIssueUrl, compactSystemDetails, describeUserAgent, detailSections, sanitizePath, systemDetails,
} from './report-issue';
import type { DiagnosticsReport } from './diagnostics/types';

const diagnostics: DiagnosticsReport = {
  level: 'full',
  generatedAt: '2026-01-01T00:00:00.000Z',
  bosun: {
    version: '0.3.0', commit: 'abcdef0', channel: 'dev', imageTag: 'sha-abcdef0', uptimeSec: 90061,
    nodeVersion: 'v20.11.1', platform: 'linux', arch: 'x64', schemaVersion: 31, widgetApiLevel: 18,
  },
  pageWidgets: [{ type: 'docker_containers', version: '1.6.0' }],
  cluster: {
    nodeCount: 2, leader: true, mixedVersions: false,
    nodes: [
      { label: 'node 1 (this)', version: '0.3.0', commit: 'abcdef0', apiLevel: 18 },
      { label: 'node 2', version: '0.3.0', commit: 'abcdef0', apiLevel: 18 },
    ],
    update: null,
  },
  servers: {
    total: 4, online: 3, offline: 1, linux: 3, windows: 1, platforms: { linux: 3, windows: 1 },
    os: [{ label: 'Ubuntu 24.04', count: 3 }, { label: 'Windows 11', count: 1 }], dockerHosts: 2,
  },
  widgets: {
    packages: [{ id: 'docker_containers', version: '1.6.0', source: 'repository' }],
    repository: 'default', channel: 'Stable', blocked: [],
  },
  serverErrors: ['something failed'],
};

describe('sanitizePath', () => {
  it('removes query strings and fragments', () => {
    expect(sanitizePath('/servers/0bb6de5d-ef2e-4225-b171-f6bb54cd49f7?tab=uptime#top')).toBe('/servers/<id>');
    expect(sanitizePath('/activity?user=me')).toBe('/activity');
  });

  it('replaces ids, including dashboard slugs and known dynamic routes', () => {
    expect(sanitizePath('/widgets/541e5a3d-bb8e-4249-829e-ef27f7379640/shell')).toBe('/widgets/<id>/shell');
    expect(sanitizePath('/dashboards/home')).toBe('/dashboards/<id>');
    expect(sanitizePath('/stats/0bb6de5d-ef2e-4225-b171-f6bb54cd49f7')).toBe('/stats/<id>');
    expect(sanitizePath('/settings/servers/0bb6de5d-ef2e-4225-b171-f6bb54cd49f7')).toBe('/settings/servers/<id>');
    expect(sanitizePath('/activity/123')).toBe('/activity/<id>');
    expect(sanitizePath('/settings/users/alice')).toBe('/settings/users/<id>');
    expect(sanitizePath('/api/abcdef0123456789')).toBe('/api/<id>');
  });

  it('keeps real pages and strips a host and an IP', () => {
    expect(sanitizePath('/settings/servers/new')).toBe('/settings/servers/new');
    expect(sanitizePath('/settings/updates')).toBe('/settings/updates');
    expect(sanitizePath('https://bosun.example.com/servers/0bb6de5d-ef2e-4225-b171-f6bb54cd49f7')).toBe('/servers/<id>');
    expect(sanitizePath('/servers/192.168.1.5')).toBe('/servers/<id>');
    expect(sanitizePath('')).toBe('/');
  });
});

describe('describeUserAgent', () => {
  it('names the common browsers and operating systems', () => {
    expect(describeUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'))
      .toEqual({ browser: 'Chrome 131.0.0.0', os: 'Windows' });
    expect(describeUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_1) AppleWebKit/605.1.15 Version/17.1 Safari/605.1.15'))
      .toEqual({ browser: 'Safari 17.1', os: 'macOS' });
    expect(describeUserAgent('Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/121.0'))
      .toEqual({ browser: 'Firefox 121.0', os: 'Linux' });
    expect(describeUserAgent('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36'))
      .toEqual({ browser: 'Chrome 120.0.0.0', os: 'Android' });
    expect(describeUserAgent('')).toEqual({ browser: 'Unknown browser', os: 'Unknown OS' });
  });
});

describe('systemDetails', () => {
  it('shows the version, sanitized page, browser and display settings', () => {
    const text = systemDetails({
      version: '0.2.0',
      commit: 'abcdef0',
      channel: 'dev',
      widgetApiLevel: 18,
      pathname: '/servers/0bb6de5d-ef2e-4225-b171-f6bb54cd49f7?tab=uptime',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1440, height: 900 },
      theme: 'dark',
    });
    expect(text).toContain('Bosun version: 0.2.0');
    expect(text).toContain('Commit: abcdef0');
    expect(text).toContain('Channel: dev');
    expect(text).toContain('Widget API level: 18');
    expect(text).toContain('Page: /servers/<id>');
    expect(text).toContain('Browser: Chrome 131.0.0.0');
    expect(text).toContain('OS: Windows');
    expect(text).toContain('Viewport: 1440\u00d7900');
    expect(text).toContain('Theme: dark');
    expect(text).not.toContain('0bb6de5d');
    expect(text).not.toContain('?tab=');
  });

  it('uses unknown for values the browser or health endpoint did not provide', () => {
    const text = systemDetails({ pathname: '/', userAgent: '', viewport: null, theme: null });
    expect(text).toContain('Bosun version: unknown');
    expect(text).toContain('Commit: unknown');
    expect(text).toContain('Widget API level: unknown');
    expect(text).toContain('Viewport: unknown');
    expect(text).toContain('Theme: unknown');
  });
});

describe('buildIssueUrl', () => {
  const parse = (url: string) => new URL(url);

  it('uses the repository, label and Markdown body for each type', () => {
    const bug = parse(buildIssueUrl({ type: 'bug', title: 'Crash on save', description: 'It crashes.' }));
    expect(bug.origin + bug.pathname).toBe(`https://github.com/${BOSUN_ISSUES_REPO}/issues/new`);
    expect(bug.searchParams.get('title')).toBe('Crash on save');
    expect(bug.searchParams.get('labels')).toBe('bug');
    expect(bug.searchParams.get('body')).toContain('## Description');
    expect(bug.searchParams.get('body')).toContain('It crashes.');

    const feature = parse(buildIssueUrl({ type: 'feature', title: 'Add dark mode', description: 'Please.' }));
    expect(feature.searchParams.get('labels')).toBe('enhancement');
  });

  it('adds the exact system details in a fenced section', () => {
    const url = parse(buildIssueUrl({
      type: 'bug', title: 'X', description: 'Y', details: 'Bosun version: 1\nPage: /servers/<id>',
    }));
    expect(url.searchParams.get('body')).toContain('## System details');
    expect(url.searchParams.get('body')).toContain('```\nBosun version: 1\nPage: /servers/<id>\n```');
  });

  it('encodes values and keeps a custom repository', () => {
    const url = parse(buildIssueUrl({
      type: 'feature', title: 'A & B?', description: 'Line one\nLine two', repo: 'acme/widgets',
    }));
    expect(url.pathname).toBe('/acme/widgets/issues/new');
    expect(url.searchParams.get('title')).toBe('A & B?');
    expect(url.searchParams.get('body')).toContain('Line one\nLine two');
  });

  it('shortens a long description with a visible note so the URL stays under the limit', () => {
    const url = buildIssueUrl({
      type: 'bug', title: 'Long report', description: 'x'.repeat(20_000), details: 'Bosun version: 1',
    });
    expect(url.length).toBeLessThanOrEqual(MAX_ISSUE_URL_LENGTH);
    const body = parse(url).searchParams.get('body') ?? '';
    expect(body).toContain('Description shortened to fit GitHub');
    expect(body).toContain('## System details');
  });

  it('caps a title at GitHub\'s title limit', () => {
    const url = parse(buildIssueUrl({ type: 'bug', title: 't'.repeat(400), description: '' }));
    expect(url.searchParams.get('title')).toHaveLength(256);
  });
});

describe('detailSections', () => {
  it('shows the server-side groups with versions and counts only', () => {
    const sections = detailSections({
      pathname: '/dashboards/home',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
      viewport: { width: 1440, height: 900 },
      theme: 'dark',
      diagnostics,
    });
    const byTitle = Object.fromEntries(sections.map(s => [s.title, s.lines]));
    expect(byTitle.Bosun).toEqual(expect.arrayContaining([
      'Bosun version: 0.3.0', 'Commit: abcdef0', 'Channel: dev', 'Widget API level: 18',
      'Image tag: sha-abcdef0', 'Node.js: v20.11.1', 'Platform: linux/x64', 'Database schema: 31', 'Uptime: 1d 1h',
    ]));
    expect(byTitle.Cluster).toEqual(expect.arrayContaining([
      'Nodes: 2', 'This node is leader: yes', 'node 1 (this): 0.3.0, commit abcdef0, widget API 18', 'Mixed versions: no', 'Update in progress: no',
    ]));
    expect(byTitle.Servers).toEqual(expect.arrayContaining([
      'Total: 4 (online 3, offline 1)', 'Platforms: Linux 3, Windows 1', 'Operating systems: Ubuntu 24.04 \u00d73, Windows 11 \u00d71', 'Docker hosts: 2',
    ]));
    expect(byTitle.Widgets).toEqual(expect.arrayContaining([
      'Installed: docker_containers 1.6.0 (repository)', 'Repository: default', 'Channel: Stable', 'Blocked by API level: none',
    ]));
    expect(byTitle['This page']).toEqual(['Page: /dashboards/<id>', 'Widgets: docker_containers (1.6.0)']);
    expect(byTitle['Recent server errors']).toEqual(['something failed']);
  });

  it('adds the widgets on the page with their look and no titles', () => {
    const sections = detailSections({
      pathname: '/servers/0bb6de5d-ef2e-4225-b171-f6bb54cd49f7',
      diagnostics,
      pageWidgets: [{ type: 'cpu_memory', version: '1.2.0', look: 'cores' }, { type: 'docker_containers', version: '1.6.0', look: null }],
      browserErrors: ['boom (/app/chunk.js:1)'],
    });
    const page = sections.find(s => s.title === 'This page');
    expect(page?.lines).toEqual([
      'Page: /servers/<id>',
      'Widgets: cpu_memory (1.2.0, look: cores), docker_containers (1.6.0)',
    ]);
    expect(sections.find(s => s.title === 'Recent browser errors')?.lines).toEqual(['boom (/app/chunk.js:1)']);
  });

  it('works without diagnostics, keeping the health-endpoint fallback', () => {
    const sections = detailSections({
      version: '0.2.0', commit: 'abcdef0', channel: 'dev', widgetApiLevel: 18,
      pathname: '/settings/updates', userAgent: '', viewport: null, theme: null,
    });
    expect(sections.map(s => s.title)).toEqual(['Bosun', 'This page', 'Client']);
    expect(sections[0].lines).toEqual(['Bosun version: 0.2.0', 'Commit: abcdef0', 'Channel: dev', 'Widget API level: 18']);
  });
});

describe('compactSystemDetails', () => {
  it('keeps the identifying values in a handful of lines', () => {
    const text = compactSystemDetails({ pathname: '/dashboards/home', userAgent: '', diagnostics });
    expect(text).toContain('Bosun 0.3.0 (abcdef0), channel dev, widget API 18');
    expect(text).toContain('Page: /dashboards/<id>');
    expect(text).toContain('Cluster: 2 node(s)');
    expect(text).toContain('Servers: 4 (3 online, 1 offline), 2 Docker host(s)');
    expect(text.length).toBeLessThan(600);
  });
});

describe('buildIssueUrl with full diagnostics', () => {
  const parse = (url: string) => new URL(url);

  it('uses the compact summary and asks for a paste when the full details do not fit', () => {
    const details = Array.from({ length: 400 }, (_, i) => `line ${i} `.padEnd(40, 'x')).join('\n');
    const compact = compactSystemDetails({ pathname: '/dashboards/home', userAgent: '', diagnostics });
    const url = buildIssueUrl({ type: 'bug', title: 'Big report', description: 'It broke.', details, compactDetails: compact });
    expect(url.length).toBeLessThanOrEqual(MAX_ISSUE_URL_LENGTH);
    const body = parse(url).searchParams.get('body') ?? '';
    expect(body).toContain('Copy full details');
    expect(body).toContain('Bosun 0.3.0');
    expect(body).not.toContain('line 399');
  });

  it('still shortens the description after switching to the compact summary', () => {
    const details = 'x'.repeat(40_000);
    const compact = compactSystemDetails({ pathname: '/', userAgent: '', diagnostics });
    const url = buildIssueUrl({
      type: 'bug', title: 'Long', description: 'y'.repeat(20_000), details, compactDetails: compact,
    });
    expect(url.length).toBeLessThanOrEqual(MAX_ISSUE_URL_LENGTH);
    const body = parse(url).searchParams.get('body') ?? '';
    expect(body).toContain('Description shortened');
    expect(body).toContain('Copy full details');
  });
});
