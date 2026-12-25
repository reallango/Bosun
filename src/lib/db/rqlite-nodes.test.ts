import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * `getNodes()` asks rqlite's /nodes once. After a node restarts, a peer's pooled connections to it are stale, and
 * /nodes (retries = 0) reports it offline until the pool has been churned through. Then exactly one second request,
 * with retries, is allowed; a node that is really down (a failed dial, a timeout) must not be asked again.
 */

const node = (id: string, over: Record<string, unknown> = {}) => ({
  id, addr: `10.0.0.1:4001`, api_addr: `http://10.0.0.1:4001`, voter: true, reachable: true, leader: false, ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface Call { url: string; auth: string | undefined }

/** Stub fetch with one answer per request (the last one repeats). */
function stubFetch(answers: (() => Response | Promise<Response>)[]) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(url), auth: headers.Authorization });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    return await answer();
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

beforeEach(() => { process.env.AUTH_SECRET = 'test-auth-secret'; });
afterEach(() => { vi.unstubAllGlobals(); delete process.env.AUTH_SECRET; });

async function client() {
  const { RqliteClient } = await import('./rqlite-client');
  return new RqliteClient();
}

describe('which unreachable node errors are worth asking again', () => {
  it('retries only a pooled connection that died', async () => {
    const { retryUnreachableNode } = await import('./rqlite-client');
    for (const stale of [
      'EOF',
      'write tcp 10.0.0.2:4001->10.0.0.3:4001: write: broken pipe',
      'read tcp 10.0.0.2:4001->10.0.0.3:4001: read: connection reset by peer',
      'unexpected EOF',
      'use of closed network connection',
    ]) expect(retryUnreachableNode(stale), stale).toBe(true);
  });

  it('never retries a node that could not be dialled, or a timeout', async () => {
    const { retryUnreachableNode } = await import('./rqlite-client');
    for (const down of [
      'pool get: dial tcp 10.0.0.3:4002: connect: connection refused',
      'connection refused',
      'no route to host',
      'dial tcp: lookup node3: no such host',
      'timeout waiting for node to respond',
      'read tcp 10.0.0.2:4001->10.0.0.3:4001: i/o timeout',
      'context deadline exceeded',
    ]) expect(retryUnreachableNode(down), down).toBe(false);
  });

  it('does not retry an unknown or empty error', async () => {
    const { retryUnreachableNode } = await import('./rqlite-client');
    for (const odd of ['', undefined, null, 'something else happened']) expect(retryUnreachableNode(odd)).toBe(false);
  });
});

describe('asking /nodes again when a peer reports a stale connection', () => {
  it('retries once with retries=64 and uses the good answer', async () => {
    const calls = stubFetch([
      () => json({ nodes: [node('a'), node('b', { reachable: false, error: 'EOF' })] }),
      () => json({ nodes: [node('a'), node('b')] }),
    ]);
    const nodes = await (await client()).getNodes();
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('http://localhost:4001/nodes?nonvoters&ver=2&timeout=2s');
    expect(calls[1].url).toBe('http://localhost:4001/nodes?nonvoters&ver=2&timeout=2s&retries=64');
    expect(nodes.filter(n => !n.reachable)).toEqual([]);
  });

  it('does the same for a broken pipe and a reset connection', async () => {
    for (const error of ['write: broken pipe', 'read: connection reset by peer']) {
      const calls = stubFetch([
        () => json({ nodes: [node('b', { reachable: false, error })] }),
        () => json({ nodes: [node('b')] }),
      ]);
      expect((await (await client()).getNodes())[0].reachable, error).toBe(true);
      expect(calls, error).toHaveLength(2);
    }
  });

  it('asks once when every node is reachable', async () => {
    const calls = stubFetch([() => json({ nodes: [node('a'), node('b')] })]);
    await (await client()).getNodes();
    expect(calls).toHaveLength(1);
  });

  it('asks once for a node that is really down, and reports it offline straight away', async () => {
    for (const error of ['pool get: dial tcp 10.0.0.3:4002: connect: connection refused', 'timeout waiting for node to respond']) {
      const calls = stubFetch([() => json({ nodes: [node('a'), node('b', { reachable: false, error })] })]);
      const nodes = await (await client()).getNodes();
      expect(calls, error).toHaveLength(1);
      expect(nodes.find(n => n.id === 'b')?.reachable, error).toBe(false);
    }
  });

  it('keeps the first answer when the second request fails', async () => {
    for (const failure of [() => json({ error: 'boom' }, 500), () => { throw new Error('aborted'); }]) {
      const calls = stubFetch([
        () => json({ nodes: [node('a'), node('b', { reachable: false, error: 'EOF' })] }),
        failure as () => Response,
      ]);
      const nodes = await (await client()).getNodes();
      expect(calls).toHaveLength(2);
      expect(nodes.find(n => n.id === 'b')?.reachable).toBe(false);
    }
  });

  it('separates one stale node from one that is really offline', async () => {
    stubFetch([
      () => json({ nodes: [node('a'), node('b', { reachable: false, error: 'EOF' }), node('c', { reachable: false, error: 'pool get: dial tcp 10.0.0.4:4002: connect: connection refused' })] }),
      () => json({ nodes: [node('a'), node('b'), node('c', { reachable: false, error: 'pool get: dial tcp 10.0.0.4:4002: connect: connection refused' })] }),
    ]);
    const nodes = await (await client()).getNodes();
    expect(nodes.map(n => [n.id, n.reachable])).toEqual([['a', true], ['b', true], ['c', false]]);
  });

  it('does not retry when the first answer already used the whole budget', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const calls = stubFetch([
        () => { now += 8000; return json({ nodes: [node('b', { reachable: false, error: 'EOF' })] }); },
        () => json({ nodes: [node('b')] }),
      ]);
      const nodes = await (await client()).getNodes();
      expect(calls).toHaveLength(1);
      expect(nodes[0].reachable).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('sends the auth headers on both requests', async () => {
    const calls = stubFetch([
      () => json({ nodes: [node('b', { reachable: false, error: 'EOF' })] }),
      () => json({ nodes: [node('b')] }),
    ]);
    await (await client()).getNodes();
    expect(calls).toHaveLength(2);
    expect(calls[0].auth).toMatch(/^Basic /);
    expect(calls[1].auth).toBe(calls[0].auth);
  });
});
