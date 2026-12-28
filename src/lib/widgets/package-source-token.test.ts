import { describe, expect, it } from 'vitest';
import { fetchRemotePackage, listRemotePackages, SourceError } from './package-source';

const TOKEN = 'github_pat_TOKEN_FOR_PRIVATE_WIDGETS';
const REPO = 'example-org/private-widgets';

const manifest = (id: string) => JSON.stringify({
  schema: 1, id, name: id.toUpperCase(), version: '0.0.1',
  widgets: [{ type: `${id}_w`, display_name: id }],
});

interface Call { url: string; init?: { headers?: Record<string, string>; redirect?: string } }

function fakeGithub(files: Record<string, string>, opts: { status?: number } = {}) {
  const calls: Call[] = [];
  const f = async (url: string, init?: Call['init']) => {
    calls.push({ url, init });
    const respond = (status: number, body = '') => ({ ok: status < 400, status, headers: { get: () => null }, text: async () => body });
    if (opts.status) return respond(opts.status);
    const parsed = new URL(url);
    if (parsed.hostname === 'api.github.com') {
      const match = parsed.pathname.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.*)$/);
      if (!match) return respond(404);
      const path = decodeURIComponent(match[1]);
      if (files[path] !== undefined) return respond(200, files[path]);
      const children = new Map<string, string>();
      for (const p of Object.keys(files)) {
        if (!p.startsWith(`${path}/`)) continue;
        const rest = p.slice(path.length + 1);
        const first = rest.split('/')[0];
        children.set(first, rest.includes('/') ? 'dir' : 'file');
      }
      if (!children.size) return respond(404);
      return respond(200, JSON.stringify(Array.from(children).map(([name, type]) => ({ name, type, path: `${path}/${name}` }))));
    }
    if (parsed.hostname === 'raw.githubusercontent.com') {
      const match = parsed.pathname.match(/^\/[^/]+\/[^/]+\/[^/]+\/(.*)$/);
      if (match && files[decodeURIComponent(match[1])] !== undefined) return respond(200, files[decodeURIComponent(match[1])]);
    }
    return respond(404);
  };
  return { f, calls };
}

const files = () => ({
  'widgets/alpha/manifest.json': manifest('alpha'),
  'widgets/alpha/README.md': '# alpha',
});

describe('a repository access token is used for that repository only', () => {
  it('is sent as a header to api.github.com, never in a URL, and redirects are refused', async () => {
    const { f, calls } = fakeGithub(files());
    await listRemotePackages('main', f, { repo: REPO, path: 'widgets', token: TOKEN });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(new URL(call.url).hostname).toBe('api.github.com');
      expect(call.init?.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.init?.redirect).toBe('error');
      expect(call.url).not.toContain(TOKEN);
    }
  });

  it('uses the contents API with a raw Accept for files, so no request goes to another host', async () => {
    const { f, calls } = fakeGithub(files());
    const pkg = await fetchRemotePackage('main', 'alpha', f, { repo: REPO, path: 'widgets', token: TOKEN });
    expect(pkg.files).toEqual({ 'README.md': '# alpha' });
    for (const call of calls) expect(new URL(call.url).hostname).toBe('api.github.com');
    const readme = calls.find(c => c.url.includes('/contents/widgets/alpha/README.md'));
    expect(readme?.init?.headers?.Accept).toBe('application/vnd.github.raw+json');
    expect(readme?.init?.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('sends no header without a token and keeps using raw.githubusercontent.com', async () => {
    const { f, calls } = fakeGithub(files());
    await listRemotePackages('main', f, { repo: REPO, path: 'widgets' });
    expect(calls.some(c => new URL(c.url).hostname === 'raw.githubusercontent.com')).toBe(true);
    for (const call of calls) {
      expect(call.init?.headers?.Authorization).toBeUndefined();
      expect(call.init?.redirect).toBeUndefined();
    }
  });

  it('does not carry one repository\'s token to another repository', async () => {
    const { f, calls } = fakeGithub(files());
    await listRemotePackages('main', f, { repo: REPO, path: 'widgets', token: TOKEN });
    await listRemotePackages('main', f, { repo: 'example-org/public-widgets', path: 'widgets' });
    const publicCalls = calls.filter(c => c.url.includes('public-widgets'));
    expect(publicCalls.length).toBeGreaterThan(0);
    for (const call of publicCalls) expect(call.init?.headers?.Authorization).toBeUndefined();
  });
});

describe('access token errors are helpful and free of secrets', () => {
  it('explains a rejected token without echoing it', async () => {
    for (const status of [401, 403]) {
      const { f } = fakeGithub({}, { status });
      const err = await listRemotePackages('main', f, { repo: REPO, path: 'widgets', token: TOKEN })
        .then(() => null, e => e as SourceError);
      expect(err).toBeInstanceOf(SourceError);
      expect(err!.status).toBe(502);
      expect(err!.message).toMatch(/access token/i);
      expect(err!.message).toMatch(/invalid or expired|read access/i);
      expect(err!.message).not.toContain(TOKEN);
    }
  });

  it('reports a rate limit as a rate limit, with or without a token', async () => {
    const limited = async () => ({
      ok: false, status: 403, headers: { get: (name: string) => (name === 'x-ratelimit-remaining' ? '0' : null) },
      text: async () => '',
    });
    await expect(listRemotePackages('main', limited as never, { repo: REPO, path: 'widgets', token: TOKEN }))
      .rejects.toThrow(/rate limit/i);
  });

  it('does not turn a token that cannot see the folder into an empty repository', async () => {
    const { f } = fakeGithub({}, { status: 404 });
    await expect(listRemotePackages('main', f, { repo: REPO, path: 'widgets', token: TOKEN }))
      .rejects.toMatchObject({ status: 404 });
    // Without a token the same answer stays what it always was: an empty package folder.
    const plain = await listRemotePackages('main', fakeGithub({}, { status: 404 }).f, { repo: REPO, path: 'widgets' });
    expect(plain.packages).toEqual([]);
  });

  it('reports a 404 on the package folder when a token is set', async () => {
    const { f } = fakeGithub({ 'widgets/alpha/manifest.json': manifest('alpha') });
    await expect(fetchRemotePackage('main', 'missing', f, { repo: REPO, path: 'widgets', token: TOKEN }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('fails instead of following a redirect, and says so without the token', async () => {
    const redirecting = async (_url: string, init?: Call['init']) => {
      if (init?.redirect === 'error') throw new TypeError('fetch failed: redirect mode is set to error');
      throw new Error('followed a redirect');
    };
    const err = await listRemotePackages('main', redirecting as never, { repo: REPO, path: 'widgets', token: TOKEN })
      .then(() => null, e => e as SourceError);
    expect(err).toBeInstanceOf(SourceError);
    expect(err!.message).toMatch(/Could not reach GitHub/);
    expect(err!.message).not.toContain(TOKEN);
  });

  it('keeps the token out of a lower-level failure message', async () => {
    const failing = async () => { throw new Error(`socket closed while sending ${TOKEN}`); };
    const err = await listRemotePackages('main', failing as never, { repo: REPO, path: 'widgets', token: TOKEN })
      .then(() => null, e => e as SourceError);
    expect(err).toBeInstanceOf(SourceError);
    expect(err!.message).not.toContain(TOKEN);
    expect(err!.message).toContain('[redacted]');
  });
});

describe('a refusal when no token is set', () => {
  it.each([401, 403])('does not blame a token for a %i', async status => {
    const refused = async () => ({ ok: false, status, headers: { get: () => null }, text: async () => '' });
    const { listRemotePackages } = await import('./package-source');
    await expect(listRemotePackages('main', refused, { repo: 'example-org/widgets', path: 'widgets' }))
      .rejects.toThrow(`GitHub answered ${status}`);
  });
});
