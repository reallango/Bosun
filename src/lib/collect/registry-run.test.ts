import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateManifest } from '../widgets/package-manifest';
import { validateParamValues } from '../widgets/runtime/script-run';
import { credentialList, loginForRegistry, parseRegistryReports, prepareRegistryRun, registryEntries } from './registry-run';

const rows = [
  { id: 'global', name: 'Docker Hub', fields: { registry: 'https://index.docker.io/', username: 'me' }, secrets: { token: 'enc-global' }, servers: [], updated_at: '2026-01-01' },
  { id: 'scoped', name: 'Docker Hub (s1)', fields: { registry: 'docker.io', username: 'me' }, secrets: { token: 'enc-scoped' }, servers: ['s1'], updated_at: '2026-01-02' },
];

function fakeStore() {
  type Row = { window_start: number; window_sec: number; limit_count: number; remaining: number | null; spent: number; reserved: number };
  const budget = new Map<string, Row>();
  const cache: { registry: string; ref: string; digest: string; checked_at: number }[] = [];
  const key = (r: string, l: string) => `${r}|${l}`;
  const query = async (sql: string, params: unknown[]) => {
    if (sql.startsWith('SELECT id, name, public_fields')) {
      return { values: rows.map(r => [r.id, r.name, JSON.stringify(r.fields), JSON.stringify(r.servers), r.id === 'global' ? 1 : 0, r.updated_at]) };
    }
    if (sql.startsWith('SELECT id, public_fields, secrets_enc')) {
      return { values: rows.map(r => [r.id, JSON.stringify(r.fields), JSON.stringify(r.secrets), JSON.stringify(r.servers), r.updated_at]) };
    }
    if (sql.startsWith('SELECT DISTINCT registry')) return { values: [] };
    if (sql.startsWith('SELECT window_start')) {
      const row = budget.get(key(String(params[0]), String(params[1])));
      return { values: row ? [[row.window_start, row.window_sec, row.limit_count, row.remaining, row.spent, row.reserved]] : [] };
    }
    if (sql.startsWith('SELECT ref, digest')) {
      return { values: cache.filter(c => c.registry === params[0] && c.checked_at >= Number(params[1])).map(c => [c.ref, c.digest, c.checked_at]) };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  const execute = async (sql: string, params: unknown[]) => {
    if (sql.startsWith('INSERT OR IGNORE')) {
      const k = key(String(params[0]), String(params[1]));
      if (!budget.has(k)) budget.set(k, { window_start: Number(params[2]), window_sec: Number(params[3]), limit_count: Number(params[4]), remaining: null, spent: 0, reserved: 0 });
      return { rows_affected: 1 };
    }
    if (sql.startsWith('UPDATE registry_budget SET window_start')) {
      const row = budget.get(key(String(params[2]), String(params[3])));
      if (row) Object.assign(row, { window_start: Number(params[0]), spent: 0, reserved: 0, remaining: null });
      return { rows_affected: 1 };
    }
    if (sql.startsWith('UPDATE registry_budget SET reserved = reserved +')) {
      const row = budget.get(key(String(params[2]), String(params[3])));
      if (row && row.spent + row.reserved + Number(params[4]) <= Number(params[5])) {
        row.reserved += Number(params[0]);
        return { rows_affected: 1 };
      }
      return { rows_affected: 0 };
    }
    if (sql.startsWith('UPDATE registry_budget SET\n         reserved = MAX')) {
      const row = budget.get(key(String(params[6]), String(params[7])));
      if (row) {
        row.reserved = Math.max(0, row.reserved - Number(params[0]));
        row.spent += Number(params[1]);
        if (params[2] != null) row.limit_count = Number(params[2]);
        if (params[3] != null) row.window_sec = Number(params[3]);
        if (params[4] != null) row.remaining = Number(params[4]);
      }
      return { rows_affected: 1 };
    }
    if (sql.startsWith('INSERT INTO registry_digests')) {
      const i = cache.findIndex(c => c.registry === params[0] && c.ref === params[1]);
      const v = { registry: String(params[0]), ref: String(params[1]), digest: String(params[2]), checked_at: Number(params[3]) };
      if (i >= 0) cache[i] = v; else cache.push(v);
      return { rows_affected: 1 };
    }
    throw new Error(`unexpected execute: ${sql}`);
  };
  return { query, execute, budget, cache };
}

describe('registry run', () => {
  it('lists the entries that cover a server, server-scoped first, and decrypts only for the script list', async () => {
    const store = fakeStore();
    const entries = await registryEntries({ query: store.query, packageId: 'docker', serverId: 's1' });
    expect(entries.map((e: { id: string }) => e.id)).toEqual(['global', 'scoped']);
    expect(loginForRegistry(entries, 'docker.io')?.id).toBe('scoped');
    expect(loginForRegistry(entries, 'ghcr.io')?.id).toBeUndefined();
    const list = await credentialList({ query: store.query, packageId: 'docker', serverId: 's1', decrypt: (v: string) => `dec-${v}` });
    expect(list).toBe('docker.io\tme\tdec-enc-scoped\ndocker.io\tme\tdec-enc-global');
    expect(list).not.toContain('\tenc-scoped');
  });

  it('parses the lines a budgeted script prints', () => {
    expect(parseRegistryReports([
      'REGISTRY_USAGE docker.io cred-1 2',
      'REGISTRY_HEADER docker.io cred-1 100 21600 87',
      'REGISTRY_DIGEST docker.io nginx:latest sha256:abc',
      'noise',
    ].join('\n'))).toEqual({
      usage: [{ registry: 'docker.io', login: 'cred-1', count: 2 }],
      headers: [{ registry: 'docker.io', login: 'cred-1', limit: 100, windowSec: 21600, remaining: 87 }],
      digests: [{ registry: 'docker.io', ref: 'nginx:latest', digest: 'sha256:abc' }],
    });
  });

  it('the Docker image_updates and summary scripts accept these params, also when validated a second time', async () => {
    const store = fakeStore();
    const run = await prepareRegistryRun({ query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1', cacheSec: 300, now: 1_700_000_000 });
    const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets', 'docker', 'manifest.json'), 'utf8'));
    const parsed = validateManifest(raw);
    if (!parsed.ok) throw new Error(parsed.error);
    const spec = parsed.value.widgets[0].spec!;
    for (const id of ['image_updates', 'summary']) {
      const params = spec.scripts?.[id].params;
      if (!params) throw new Error(`the Docker manifest has no ${id} params`);
      // The poller hands the params straight to the script. A screen load validates the browser's args first and then
      // validates the result again in loadDataset, so the text form must survive a second pass.
      expect(() => validateParamValues(params, run.params), id).not.toThrow();
      const fromRoute = validateParamValues(params, {});
      expect(() => validateParamValues(params, fromRoute), id).not.toThrow();
    }
  });

  it('reserves the Docker Hub share, hands the cache to the script, and records usage and digests', async () => {
    const store = fakeStore();
    const run = await prepareRegistryRun({ query: store.query, execute: store.execute, packageId: 'docker', serverId: 's1', cacheSec: 300, now: 1_700_000_000 });
    expect(run.params.registry_budget).toBe('docker.io\tscoped\t20');
    expect(run.params.registry_probe).toBe(true);
    expect(run.params.registry_cache).toBe('');
    const result = await run.finish([
      'REGISTRY_USAGE docker.io scoped 2',
      'REGISTRY_HEADER docker.io scoped 100 21600 90',
      'REGISTRY_DIGEST docker.io nginx:latest sha256:abc',
    ].join('\n'));
    expect(result.usage).toEqual([{ registry: 'docker.io', login: 'scoped', count: 2 }]);
    expect(store.cache).toEqual([{ registry: 'docker.io', ref: 'nginx:latest', digest: 'sha256:abc', checked_at: 1_700_000_000 }]);
    const row = store.budget.get('docker.io|scoped')!;
    expect(row.spent).toBe(2);
    expect(row.reserved).toBe(0);
    expect(row.remaining).toBe(90);
  });
});
