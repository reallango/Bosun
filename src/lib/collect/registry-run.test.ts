import { describe, it, expect, vi } from 'vitest';
import {
  checkRegistryImages, loginForRegistry, parseLocalImageRows, registryEntries, registryLoginById,
  registryLogins, testRegistryLogin,
} from './registry-run';

const rows = [
  { id: 'global', name: 'Docker Hub', fields: { registry: 'https://index.docker.io/', username: 'me' }, secrets: { token: 'enc-global' }, servers: [], updated_at: '2026-01-01' },
  { id: 'scoped', name: 'Docker Hub (s1)', fields: { registry: 'docker.io', username: 'me' }, secrets: { token: 'enc-scoped' }, servers: ['s1'], updated_at: '2026-01-02' },
];

function fakeStore(initial: { spent?: number; limit?: number; cache?: { registry: string; ref: string; digest: string; checked_at: number }[] } = {}) {
  type Row = { window_start: number; window_sec: number; limit_count: number; remaining: number | null; spent: number; reserved: number; limit_reported: number; backoff_until: number };
  const budget = new Map<string, Row>();
  const cache = [...(initial.cache ?? [])];
  const key = (r: string, l: string) => `${r}|${l}`;
  if (initial.spent || initial.limit) {
    budget.set('docker.io|scoped', { window_start: 1_700_000_000, window_sec: 21600, limit_count: initial.limit ?? 100, remaining: null, spent: initial.spent ?? 0, reserved: 0, limit_reported: 0, backoff_until: 0 });
  }
  const query = async (sql: string, params: unknown[]) => {
    if (sql.startsWith('SELECT id, name, public_fields, servers')) {
      return { values: rows.map(r => [r.id, r.name, JSON.stringify(r.fields), JSON.stringify(r.servers), r.id === 'global' ? 1 : 0, r.updated_at]) };
    }
    if (sql.startsWith('SELECT id, name, public_fields, secrets_enc, servers, updated_at')) {
      return { values: rows.map(r => [r.id, r.name, JSON.stringify(r.fields), JSON.stringify(r.secrets), JSON.stringify(r.servers), r.updated_at]) };
    }
    if (sql.startsWith('SELECT id, name, public_fields, secrets_enc, servers FROM')) {
      const row = rows.find(r => r.id === params[2]);
      return { values: row ? [[row.id, row.name, JSON.stringify(row.fields), JSON.stringify(row.secrets), JSON.stringify(row.servers)]] : [] };
    }
    if (sql.startsWith('SELECT window_start')) {
      const row = budget.get(key(String(params[0]), String(params[1])));
      return { values: row ? [[row.window_start, row.window_sec, row.limit_count, row.remaining, row.spent, row.reserved, row.limit_reported, row.backoff_until]] : [] };
    }
    if (sql.startsWith('SELECT ref, digest')) {
      return { values: cache.filter(c => c.registry === params[0] && c.checked_at >= Number(params[1])).map(c => [c.ref, c.digest, c.checked_at]) };
    }
    if (sql.startsWith('SELECT registry, login')) {
      return { values: Array.from(budget.entries()).map(([k, v]) => { const [registry, login] = k.split('|'); return [registry, login, v.window_start, v.window_sec, v.limit_count, v.remaining, v.spent, v.reserved, 1_700_000_000, v.limit_reported, v.backoff_until]; }) };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  const execute = async (sql: string, params: unknown[]) => {
    if (sql.startsWith('INSERT OR IGNORE')) {
      const k = key(String(params[0]), String(params[1]));
      if (!budget.has(k)) budget.set(k, { window_start: Number(params[2]), window_sec: Number(params[3]), limit_count: Number(params[4]), remaining: null, spent: 0, reserved: 0, limit_reported: 0, backoff_until: 0 });
      return { rows_affected: 1 };
    }
    if (sql.startsWith('UPDATE registry_budget SET window_start')) {
      const row = budget.get(key(String(params[2]), String(params[3])));
      if (row) Object.assign(row, { window_start: Number(params[0]), spent: 0, reserved: 0, remaining: null });
      return { rows_affected: 1 };
    }
    if (sql.startsWith('UPDATE registry_budget SET reserved = reserved +')) {
      const row = budget.get(key(String(params[2]), String(params[3])));
      if (row && (params[4] == null || row.spent + row.reserved + Number(params[4]) <= Number(params[5]))) {
        row.reserved += Number(params[0]);
        return { rows_affected: 1 };
      }
      return { rows_affected: 0 };
    }
    if (sql.startsWith('UPDATE registry_budget SET\n         reserved = MAX')) {
      const row = budget.get(key(String(params[8]), String(params[9])));
      if (row) {
        row.reserved = Math.max(0, row.reserved - Number(params[0]));
        row.spent += Number(params[1]);
        if (params[2] != null) row.limit_count = Number(params[2]);
        if (params[3] != null) row.window_sec = Number(params[3]);
        if (params[4] != null) row.remaining = Number(params[4]);
        if (params[5] != null) row.limit_reported = 1;
        row.backoff_until = Math.max(row.backoff_until, Number(params[6]) || 0);
      }
      return { rows_affected: 1 };
    }
    if (sql.startsWith('INSERT INTO registry_digests')) {
      const i = cache.findIndex(c => c.registry === params[0] && c.ref === params[1]);
      const v = { registry: String(params[0]), ref: String(params[1]), digest: String(params[2]), checked_at: Number(params[3]) };
      if (i >= 0) cache[i] = v; else cache.push(v);
      return { rows_affected: 1 };
    }
    if (sql.startsWith('DELETE FROM registry_digests')) {
      for (let i = cache.length - 1; i >= 0; i--) if (cache[i].registry === params[0]) cache.splice(i, 1);
      return { rows_affected: 1 };
    }
    throw new Error(`unexpected execute: ${sql}`);
  };
  return { query, execute, budget, cache };
}

const localRow = (image: string, digest: string, extra: Record<string, unknown> = {}) => ({
  container: 'c1', stack: '', service: '', image, local_digest: digest, type: 'normal', note: '', maybe: false, ...extra,
});

describe('local rows', () => {
  it('parses the one marker line a host script prints', () => {
    const stdout = 'docker.available=1\nBOSUN_REGISTRY_ROWS {"docker_images":2,"rows":[{"container":"a","image":"nginx:1","local_digest":"sha256:x","type":"normal"}]}\n';
    expect(parseLocalImageRows(stdout)).toEqual({
      docker_images: 2,
      rows: [{ container: 'a', image: 'nginx:1', local_digest: 'sha256:x', type: 'normal' }],
    });
    expect(parseLocalImageRows('no marker')).toBeNull();
    expect(parseLocalImageRows('BOSUN_REGISTRY_ROWS {bad')).toBeNull();
  });
});

describe('registry entries', () => {
  it('lists the entries that cover a server and picks the server-scoped one', async () => {
    const store = fakeStore();
    const entries = await registryEntries({ query: store.query, packageId: 'docker', serverId: 's1' });
    expect(entries.map((e: { id: string }) => e.id)).toEqual(['global', 'scoped']);
    expect(loginForRegistry(entries, 'docker.io')?.id).toBe('scoped');
    expect(loginForRegistry(entries, 'ghcr.io')).toBeNull();
  });

  it('decrypts the token only into the Map the checker uses', async () => {
    const store = fakeStore();
    const decrypt = (v: string) => (v === 'enc-scoped' ? 'scoped-plain' : 'global-plain');
    const logins = await registryLogins({ query: store.query, packageId: 'docker', serverId: 's1', decrypt });
    expect(logins.get('docker.io')).toMatchObject({ id: 'scoped', username: 'me', token: 'scoped-plain' });
    expect(JSON.stringify(Array.from(logins))).not.toContain('enc-');
    const one = await registryLoginById({ query: store.query, packageId: 'docker', serverId: 's1', id: 'global', decrypt });
    expect(one).toMatchObject({ id: 'global', registry: 'docker.io', token: 'global-plain' });
    expect(await registryLoginById({ query: store.query, packageId: 'docker', serverId: 's2', id: 'scoped', decrypt: (v: string) => v })).toBeNull();
  });
});

describe('checkRegistryImages', () => {
  it('compares digests, keeps registry and login, and reports a rejected login', async () => {
    const store = fakeStore();
    const client = {
      headManifest: vi.fn(async ({ repository }: { repository: string }) => {
        if (repository === 'library/nginx') return { kind: 'ok', digest: 'sha256:same' };
        if (repository === 'library/redis') return { kind: 'ok', digest: 'sha256:new' };
        return { kind: 'login_rejected', status: 401 };
      }),
    };
    const local = {
      docker_images: 2,
      rows: [
        localRow('nginx:1.27', 'sha256:same', { container: 'web' }),
        localRow('redis:7', 'sha256:old', { container: 'cache' }),
        localRow('ghcr.io/owner/private:1', 'sha256:p', { container: 'private' }),
        localRow('myapp:api', '', { container: 'build', type: 'local', note: 'built locally' }),
      ],
    };
    const checked = await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 300, local, now: 1_700_000_000, decrypt: (v: string) => `dec-${v}`, client: client as never,
    });
    expect(checked.rows.map((r: Record<string, unknown>) => [r.container, r.update, r.note, r.registry, r.login])).toEqual([
      ['web', 'up to date', '', 'docker.io', 'scoped'],
      ['cache', 'available', '', 'docker.io', 'scoped'],
      ['private', '', 'needs credentials', 'ghcr.io', 'anonymous'],
      ['build', '', 'built locally', 'docker.io', 'scoped'],
    ]);
    expect(checked.summary).toMatchObject({ available: 1, total: 4, checked: 2, unknown: 2, needs_login: false, rate_limited: false, skipped: 0 });
    expect(store.cache.map(c => c.digest)).toEqual(['sha256:same', 'sha256:new']);
  });

  it('shows a rejected login instead of treating the row as up to date', async () => {
    const store = fakeStore();
    const client = { headManifest: vi.fn(async () => ({ kind: 'login_rejected', status: 401 })) };
    const checked = await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 300, local: { docker_images: 1, rows: [localRow('nginx:1', 'sha256:same')] },
      now: 1_700_000_000, decrypt: (v: string) => v, client: client as never,
    });
    expect(checked.rows[0]).toMatchObject({
      update: '', remote_digest: '', note: 'registry login rejected (check Docker -> Manage -> Credentials)',
    });
  });

  it('reports a tag that moved locally as available without asking the registry', async () => {
    const store = fakeStore();
    const client = { headManifest: vi.fn(async () => ({ kind: 'ok', digest: 'sha256:old' })) };
    const checked = await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 300, local: { docker_images: 1, rows: [localRow('busybox:latest', '', {
        container: 'old', image_id: 'sha256:old', tag_id: 'sha256:new',
      })] },
      now: 1_700_000_000, decrypt: (v: string) => v, client: client as never,
    });
    expect(client.headManifest).not.toHaveBeenCalled();
    expect(checked.rows[0]).toMatchObject({
      update_available: true, update: 'available', note: 'the tag now points to another local image', image_id: 'sha256:old',
    });
  });

  it('keeps a container created from an image id unknown with a note', async () => {
    const store = fakeStore();
    const client = { headManifest: vi.fn(async () => ({ kind: 'ok', digest: 'sha256:x' })) };
    const checked = await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 300, local: { docker_images: 0, rows: [localRow('sha256:abc', '', { container: 'tmp', type: 'imageid', image_id: 'sha256:abc', note: 'created from an image ID' })] },
      now: 1_700_000_000, decrypt: (v: string) => v, client: client as never,
    });
    expect(client.headManifest).not.toHaveBeenCalled();
    expect(checked.rows[0]).toMatchObject({ update_available: null, update: '', note: 'created from an image ID' });
  });

  it('does not check a registry that runs on the host itself', async () => {
    const store = fakeStore();
    const client = { headManifest: vi.fn(async () => ({ kind: 'local_registry' })) };
    const checked = await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 300, local: { docker_images: 0, rows: [localRow('localhost:5000/team/app:dev', 'sha256:same')] },
      now: 1_700_000_000, decrypt: (v: string) => v, client: client as never,
    });
    expect(client.headManifest).not.toHaveBeenCalled();
    expect(checked.rows[0]).toMatchObject({
      update_available: null, note: 'local registry on the host: not checked from Bosun',
    });
  });

  it('says when a token realm is not HTTPS instead of reusing a digest', async () => {
    const store = fakeStore();
    const client = { headManifest: vi.fn(async () => ({ kind: 'login_rejected', reason: 'insecure_realm' })) };
    const checked = await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 300, local: { docker_images: 1, rows: [localRow('nginx:1', 'sha256:same')] },
      now: 1_700_000_000, decrypt: (v: string) => v, client: client as never,
    });
    expect(checked.rows[0]).toMatchObject({
      update: '', remote_digest: '',
      note: 'registry login rejected: the token service is not HTTPS (check Docker -> Manage -> Credentials)',
    });
  });

  it('shares one digest cache between servers and equivalent references within the TTL', async () => {
    const store = fakeStore();
    const client = { headManifest: vi.fn(async () => ({ kind: 'ok', digest: 'sha256:same' })) };
    const opts = {
      query: store.query, execute: store.execute, packageId: 'docker', cacheSec: 300,
      now: 1_700_000_000, decrypt: (v: string) => v, client: client as never,
    };
    await checkRegistryImages({ ...opts, serverId: 's1', local: { docker_images: 1, rows: [localRow('nginx:1', 'sha256:same')] } });
    await checkRegistryImages({ ...opts, serverId: 's2', local: { docker_images: 1, rows: [localRow('docker.io/library/nginx:1', 'sha256:same')] } });
    expect(client.headManifest).toHaveBeenCalledTimes(1);
    expect(store.cache.map(c => c.ref)).toEqual(['library/nginx:1']);
  });

  it('never spends more than one third of the last known Docker Hub limit', async () => {
    const store = fakeStore({ limit: 100 });
    const client = { headManifest: vi.fn(async () => ({ kind: 'ok', digest: 'sha256:x' })) };
    const local = {
      docker_images: 50,
      rows: Array.from({ length: 50 }, (_, i) => localRow(`library/app${i}:1`, 'sha256:x', { container: `c${i}` })),
    };
    await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 0, local, now: 1_700_000_000, decrypt: (v: string) => v, client: client as never, maxPerRun: 100,
    });
    expect(client.headManifest.mock.calls.length).toBeLessThanOrEqual(33);
    const row = store.budget.get('docker.io|scoped');
    expect(row!.spent + row!.reserved).toBeLessThanOrEqual(33);
  });

  it('does not cap a registry other than Docker Hub at 33 when it reports no limit', async () => {
    const store = fakeStore();
    const client = { headManifest: vi.fn(async () => ({ kind: 'ok', digest: 'sha256:x' })) };
    const local = {
      docker_images: 50,
      rows: Array.from({ length: 50 }, (_, i) => localRow(`ghcr.io/owner/app${i}:1`, 'sha256:x', { container: `c${i}` })),
    };
    const checked = await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 0, local, now: 1_700_000_000, decrypt: (v: string) => v, client: client as never, maxPerRun: 100,
    });
    expect(client.headManifest).toHaveBeenCalledTimes(50);
    expect(store.budget.get('ghcr.io|anonymous')).toMatchObject({ limit_count: 0, limit_reported: 0, spent: 50 });
    expect(checked.summary).toMatchObject({ checked: 50, skipped: 0, rate_limited: false });
  });

  it('uses one third of a limit another registry reports, and marks the rest as budget-skipped', async () => {
    const store = fakeStore();
    store.budget.set('ghcr.io|anonymous', {
      window_start: 1_700_000_000, window_sec: 21600, limit_count: 30, remaining: 30,
      spent: 0, reserved: 0, limit_reported: 1, backoff_until: 0,
    });
    const client = { headManifest: vi.fn(async () => ({ kind: 'ok', digest: 'sha256:x' })) };
    const local = {
      docker_images: 50,
      rows: Array.from({ length: 50 }, (_, i) => localRow(`ghcr.io/owner/app${i}:1`, 'sha256:x', { container: `c${i}` })),
    };
    const checked = await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 0, local, now: 1_700_000_000, decrypt: (v: string) => v, client: client as never, maxPerRun: 100,
    });
    expect(client.headManifest).toHaveBeenCalledTimes(10);
    expect(store.budget.get('ghcr.io|anonymous')).toMatchObject({ limit_count: 30, limit_reported: 1, spent: 10 });
    expect(checked.summary).toMatchObject({ skipped: 40, rate_limited: true });
    expect(checked.rows[49].note).toContain('keeping under ghcr.io rate limit');
  });

  it('uses a limit reported during the run for the rest of that run', async () => {
    const store = fakeStore();
    const client = {
      headManifest: vi.fn(async () => ({ kind: 'ok', digest: 'sha256:x', rateLimit: { limit: 30, windowSec: 21600, remaining: 30 } })),
    };
    const local = {
      docker_images: 50,
      rows: Array.from({ length: 50 }, (_, i) => localRow(`ghcr.io/owner/app${i}:1`, 'sha256:x', { container: `c${i}` })),
    };
    await checkRegistryImages({
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 0, local, now: 1_700_000_000, decrypt: (v: string) => v, client: client as never, maxPerRun: 100,
    });
    expect(client.headManifest.mock.calls.length).toBeLessThanOrEqual(10);
    expect(store.budget.get('ghcr.io|anonymous')).toMatchObject({ limit_count: 30, limit_reported: 1 });
  });

  it('backs off a registry that answers 429 and checks it again after the backoff', async () => {
    const store = fakeStore();
    const client = { headManifest: vi.fn(async () => ({ kind: 'rate_limited', status: 429 })) };
    const opts = {
      query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1',
      cacheSec: 0, local: { docker_images: 1, rows: [localRow('ghcr.io/owner/app:1', 'sha256:x')] },
      decrypt: (v: string) => v, client: client as never,
    };
    const first = await checkRegistryImages({ ...opts, now: 1_700_000_000 });
    expect(first.rows[0].note).toBe('rate limited by ghcr.io');
    expect(store.budget.get('ghcr.io|anonymous')!.backoff_until).toBe(1_700_000_900);

    client.headManifest.mockClear();
    const during = await checkRegistryImages({ ...opts, now: 1_700_000_060 });
    expect(client.headManifest).not.toHaveBeenCalled();
    expect(during.rows[0].note).toContain('rate limited by ghcr.io');

    const after = await checkRegistryImages({ ...opts, now: 1_700_000_901 });
    expect(client.headManifest).toHaveBeenCalledTimes(1);
    expect(after.rows[0].note).toBe('rate limited by ghcr.io');
  });
});

describe('testRegistryLogin', () => {
  it('reports success and the registry errors clearly', async () => {
    const okClient = { headManifest: vi.fn(async () => ({ kind: 'ok', digest: 'sha256:x' })) };
    expect(await testRegistryLogin({ registry: 'docker.io', login: { id: 'c', username: 'u', token: 't' }, client: okClient as never }))
      .toMatchObject({ ok: true, message: 'login works: library/busybox:latest' });
    const rejected = { headManifest: vi.fn(async () => ({ kind: 'login_rejected', status: 401 })) };
    expect(await testRegistryLogin({ registry: 'docker.io', login: null, client: rejected as never }))
      .toMatchObject({ ok: false, kind: 'rejected', message: 'rejected (check the username/token)' });
    const limited = { headManifest: vi.fn(async () => ({ kind: 'rate_limited', status: 429 })) };
    expect(await testRegistryLogin({ registry: 'docker.io', login: null, client: limited as never }))
      .toMatchObject({ ok: false, kind: 'rate_limited', message: expect.stringContaining('rate limited') });
  });
});
