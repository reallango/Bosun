import { describe, it, expect } from 'vitest';
import { NextRequest } from 'next/server';
import { config, loginUrl, middleware } from './middleware';

// Behind the container's nginx, Next sees itself as localhost:3000 whatever address the browser used.
const internal = (path: string, headers: Record<string, string> = {}) => new NextRequest(`http://localhost:3000${path}`, { headers });

describe('the sign-in redirect', () => {
  it('goes to the address the browser used, not Next\'s internal one', () => {
    const res = middleware(internal('/servers', { host: '192.168.1.160:3042' }));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://192.168.1.160:3042/login');
  });

  it('keeps https behind a tunnel or TLS proxy', () => {
    expect(String(loginUrl(internal('/', { host: 'bosun.example.test', 'x-forwarded-proto': 'https' })))).toBe('https://bosun.example.test/login');
    expect(String(loginUrl(internal('/', { host: '[fd00::5]:3042', 'x-forwarded-proto': 'http, https' })))).toBe('http://[fd00::5]:3042/login');
  });

  it('falls back to the request address for an odd Host', () => {
    for (const host of ['evil.test/path', 'a b', 'x@y']) expect(String(loginUrl(internal('/', { host })))).toBe('http://localhost:3000/login');
  });

  it('lets signed-in pages, sign-in pages and the API through', () => {
    for (const req of [internal('/servers', { cookie: 'access_token=x' }), internal('/login'), internal('/api/health')]) {
      expect(middleware(req).headers.get('location')).toBeNull();
    }
  });
});

describe('the phone decision links', () => {
  it('are public under /decide/ only', () => {
    for (const path of ['/decide/abc', '/decide/abc?x=1']) {
      expect(middleware(internal(path)).headers.get('location')).toBeNull();
    }
  });

  it('do not open up /decide without a token or look-alike prefixes', () => {
    for (const path of ['/decide', '/decide/', '/decidex/abc', '/settings/access-requests']) {
      const res = middleware(internal(path));
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('http://localhost:3000/login');
    }
  });
});

describe('the MCP OAuth discovery probes', () => {
  it('reach their JSON handlers without a session or any custom header', () => {
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/api/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/api/mcp',
      '/.well-known/openid-configuration',
    ]) {
      const res = middleware(internal(path));
      expect(res.headers.get('location')).toBeNull();
    }
  });

  it('do not open up the rest of /.well-known or look-alike prefixes', () => {
    for (const path of [
      '/.well-known/anything-else',
      '/.well-known/oauth-protected-resourcex',
      '/.well-known/oauth-authorization-server-evil/metadata',
    ]) {
      const res = middleware(internal(path));
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('http://localhost:3000/login');
    }
  });
});

describe('the middleware matcher', () => {
  // Next compiles the matcher as a path pattern; for this pattern (no parameters) the source is also a plain regex.
  const matches = (path: string) => new RegExp(`^${config.matcher[0]}$`).test(path);

  it('skips API and WebSocket paths so their request bodies are never cloned', () => {
    for (const path of ['/api/health', '/api/servers/s1/widget-streams/files/upload', '/ws/socket', '/ws/']) {
      expect(matches(path)).toBe(false);
    }
  });

  it('still matches pages and look-alike prefixes', () => {
    for (const path of ['/', '/login', '/setup', '/servers', '/apiary', '/wss', '/apix/y']) {
      expect(matches(path)).toBe(true);
    }
  });
});
