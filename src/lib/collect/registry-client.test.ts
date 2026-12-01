import { describe, it, expect, vi } from 'vitest';
import { createRegistryClient, isLoopbackRegistry, parseChallenge, parseImageRef } from './registry-client';

type Call = { url: string; init: RequestInit };
type Reply = { status: number; headers?: Record<string, string>; body?: unknown };

function response({ status, headers = {}, body }: Reply): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
}

function clientWith(replies: Reply[], now = () => 1_000_000) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    const reply = replies.shift();
    if (!reply) throw new Error('no reply left');
    return response(reply);
  });
  return { client: createRegistryClient({ fetch: fetch as unknown as typeof globalThis.fetch, now }), calls };
}

const challenge = {
  'www-authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/busybox:pull"',
};

describe('parseImageRef', () => {
  it('normalises Docker Hub short names and aliases', () => {
    expect(parseImageRef('busybox')).toEqual({ registry: 'docker.io', repository: 'library/busybox', tag: 'latest' });
    expect(parseImageRef('library/nginx:1.27')).toEqual({ registry: 'docker.io', repository: 'library/nginx', tag: '1.27' });
    expect(parseImageRef('docker.io/library/redis:7')).toEqual({ registry: 'docker.io', repository: 'library/redis', tag: '7' });
    expect(parseImageRef('index.docker.io/user/app:1')).toEqual({ registry: 'docker.io', repository: 'user/app', tag: '1' });
    expect(parseImageRef('registry-1.docker.io/user/app')).toEqual({ registry: 'docker.io', repository: 'user/app', tag: 'latest' });
    expect(parseImageRef('ghcr.io/owner/app:v1')).toEqual({ registry: 'ghcr.io', repository: 'owner/app', tag: 'v1' });
    expect(parseImageRef('localhost:5000/team/app:dev')).toEqual({ registry: 'localhost:5000', repository: 'team/app', tag: 'dev' });
  });
});

describe('parseChallenge', () => {
  it('reads the Bearer parameters', () => {
    expect(parseChallenge(challenge['www-authenticate'])).toEqual({
      realm: 'https://auth.docker.io/token', service: 'registry.docker.io', scope: 'repository:library/busybox:pull',
    });
    expect(parseChallenge('Basic realm="x"')).toBeNull();
  });
});

describe('registry client', () => {
  it('recognises a registry on the host itself', () => {
    for (const registry of ['localhost', 'localhost:5000', '127.0.0.1', '127.1.2.3:5000', '[::1]', '[::1]:5000']) {
      expect(isLoopbackRegistry(registry), registry).toBe(true);
    }
    for (const registry of ['docker.io', 'ghcr.io', 'registry.example:5000']) expect(isLoopbackRegistry(registry), registry).toBe(false);
  });

  it('does not request a registry that runs on the host', async () => {
    const { client, calls } = clientWith([]);
    for (const registry of ['localhost:5000', '127.0.0.1', '[::1]']) {
      expect(await client.headManifest({ registry, repository: 'team/app', tag: 'dev' })).toEqual({ kind: 'local_registry' });
    }
    expect(calls).toHaveLength(0);
  });

  it('never sends basic credentials to a plain-http token realm', async () => {
    const { client, calls } = clientWith([
      { status: 401, headers: { 'www-authenticate': 'Bearer realm="http://auth.example/token",service="registry.example",scope="repository:team/app:pull"' } },
    ]);
    const result = await client.headManifest({
      registry: 'registry.example', repository: 'team/app', tag: 'v1',
      login: { id: 'cred', username: 'me', token: 'secret-token' },
    });
    expect(result).toMatchObject({ kind: 'login_rejected', reason: 'insecure_realm' });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });

  it('treats an anonymous plain-http realm as an error without a request', async () => {
    const { client, calls } = clientWith([
      { status: 401, headers: { 'www-authenticate': 'Bearer realm="http://auth.example/token"' } },
    ]);
    expect(await client.headManifest({ registry: 'registry.example', repository: 'team/app', tag: 'v1' })).toMatchObject({
      kind: 'error', reason: 'insecure_realm',
    });
    expect(calls).toHaveLength(1);
  });

  it('asks for an OCI index, a Docker manifest list and a manifest v2', async () => {
    const { client, calls } = clientWith([
      { status: 200, headers: { 'docker-content-digest': 'sha256:abc' } },
    ]);
    await client.headManifest({ registry: 'ghcr.io', repository: 'owner/app', tag: 'v1' });
    const accept = String((calls[0].init.headers as Record<string, string>).Accept);
    expect(accept).toContain('application/vnd.oci.image.index.v1+json');
    expect(accept).toContain('application/vnd.docker.distribution.manifest.list.v2+json');
    expect(accept).toContain('application/vnd.docker.distribution.manifest.v2+json');
  });

  it('gets an anonymous token and retries the HEAD', async () => {
    const { client, calls } = clientWith([
      { status: 401, headers: challenge },
      { status: 200, body: { token: 'anon-token', expires_in: 300 } },
      { status: 200, headers: { 'docker-content-digest': 'sha256:abc', 'ratelimit-limit': '100;w=21600', 'ratelimit-remaining': '87;w=21600' } },
    ]);
    const result = await client.headManifest({ registry: 'docker.io', repository: 'library/busybox', tag: 'latest' });
    expect(result).toMatchObject({ kind: 'ok', digest: 'sha256:abc', rateLimit: { limit: 100, windowSec: 21600, remaining: 87 } });
    expect(calls[0].url).toBe('https://registry-1.docker.io/v2/library/busybox/manifests/latest');
    expect(calls[1].url).toContain('https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fbusybox%3Apull');
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect((calls[2].init.headers as Record<string, string>).Authorization).toBe('Bearer anon-token');
  });

  it('uses basic auth with a login at the token step', async () => {
    const { client, calls } = clientWith([
      { status: 401, headers: challenge },
      { status: 200, body: { token: 'user-token', expires_in: 300 } },
      { status: 200, headers: { 'docker-content-digest': 'sha256:def' } },
    ]);
    const result = await client.headManifest({
      registry: 'docker.io', repository: 'library/busybox', tag: 'latest',
      login: { id: 'cred', username: 'me', token: 'secret-token' },
    });
    expect(result.kind).toBe('ok');
    const expected = `Basic ${Buffer.from('me:secret-token').toString('base64')}`;
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe(expected);
  });

  it('reports a rejected login when the token step answers 401', async () => {
    const { client } = clientWith([
      { status: 401, headers: challenge },
      { status: 401, body: { detail: 'incorrect username or password' } },
    ]);
    const result = await client.headManifest({
      registry: 'docker.io', repository: 'library/busybox', tag: 'latest',
      login: { id: 'cred', username: 'me', token: 'wrong-token' },
    });
    expect(result.kind).toBe('login_rejected');
    expect(JSON.stringify(result)).not.toContain('wrong-token');
  });

  it('reports 429 clearly, with the rate-limit headers', async () => {
    const { client } = clientWith([
      { status: 429, headers: { 'ratelimit-limit': '100;w=21600', 'ratelimit-remaining': '0;w=21600' } },
    ]);
    const result = await client.headManifest({ registry: 'docker.io', repository: 'library/busybox', tag: 'latest' });
    expect(result).toMatchObject({ kind: 'rate_limited', status: 429, rateLimit: { limit: 100, remaining: 0 } });
  });

  it('caches a bearer token per registry, login and scope', async () => {
    const { client, calls } = clientWith([
      { status: 401, headers: challenge },
      { status: 200, body: { token: 'cached-token', expires_in: 300 } },
      { status: 200, headers: { 'docker-content-digest': 'sha256:1' } },
      { status: 401, headers: challenge },
      { status: 200, headers: { 'docker-content-digest': 'sha256:1' } },
    ]);
    await client.headManifest({ registry: 'docker.io', repository: 'library/busybox', tag: 'latest' });
    await client.headManifest({ registry: 'docker.io', repository: 'library/busybox', tag: 'latest' });
    expect(calls).toHaveLength(5);
    expect(calls.filter(c => c.url.includes('/token'))).toHaveLength(1);
  });

  it('never puts a token in a thrown error', async () => {
    const fetch = vi.fn(async () => { throw new Error('network down'); });
    const client = createRegistryClient({ fetch });
    const result = await client.headManifest({
      registry: 'ghcr.io', repository: 'owner/app', tag: 'v1',
      login: { id: 'cred', username: 'me', token: 'super-secret' },
    });
    expect(result.kind).toBe('unreachable');
    expect(JSON.stringify(result)).not.toContain('super-secret');
  });

  it('reports a missing manifest as not_found', async () => {
    const { client } = clientWith([{ status: 404 }]);
    expect((await client.headManifest({ registry: 'ghcr.io', repository: 'owner/app', tag: 'v1' })).kind).toBe('not_found');
  });
});
