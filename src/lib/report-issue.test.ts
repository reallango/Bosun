import { describe, expect, it } from 'vitest';
import {
  BOSUN_ISSUES_REPO, MAX_ISSUE_URL_LENGTH, buildIssueUrl, describeUserAgent, sanitizePath, systemDetails,
} from './report-issue';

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
