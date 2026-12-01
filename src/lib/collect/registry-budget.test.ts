import { describe, it, expect } from 'vitest';
import {
  allowanceFor, createRegistryBudget, normalizeRegistry, parseLimitHeader, parseRemainingHeader, registryOfImage,
} from './registry-budget';

describe('registry budget', () => {
  it('normalises registry hosts and image references', () => {
    expect(normalizeRegistry('https://index.docker.io/v1/')).toBe('docker.io');
    expect(normalizeRegistry('registry-1.docker.io')).toBe('docker.io');
    expect(normalizeRegistry('ghcr.io')).toBe('ghcr.io');
    expect(registryOfImage('busybox')).toBe('docker.io');
    expect(registryOfImage('library/busybox:1.36')).toBe('docker.io');
    expect(registryOfImage('ghcr.io/o/app:1')).toBe('ghcr.io');
    expect(registryOfImage('registry.lan:5000/app')).toBe('registry.lan:5000');
  });

  it('reads Docker Hub rate-limit headers', () => {
    expect(parseLimitHeader('100;w=21600')).toEqual({ limit: 100, windowSec: 21600 });
    expect(parseLimitHeader('100')).toEqual({ limit: 100, windowSec: 0 });
    expect(parseLimitHeader('nonsense')).toBeNull();
    expect(parseRemainingHeader('87;w=21600')).toEqual({ remaining: 87, windowSec: 21600 });
    expect(parseRemainingHeader('0')).toEqual({ remaining: 0, windowSec: 0 });
  });

  it('gives one third of the limit, and nothing when other machines are using it', () => {
    const now = 1_700_000_000;
    expect(allowanceFor(null, now)).toMatchObject({ allowance: 20, cap: 33, limit: 100, others: false });
    expect(allowanceFor({ window_start: now, window_sec: 21600, limit_count: 100, remaining: 100, spent: 20, reserved: 0 }, now))
      .toMatchObject({ allowance: 13, cap: 33, others: false });
    expect(allowanceFor({ window_start: now, window_sec: 21600, limit_count: 100, remaining: 50, spent: 0, reserved: 0 }, now))
      .toMatchObject({ allowance: 0, others: true });
    // an expired window starts again
    expect(allowanceFor({ window_start: now - 21600, window_sec: 21600, limit_count: 100, remaining: 0, spent: 33, reserved: 0 }, now))
      .toMatchObject({ allowance: 20, spent: 0, reserved: 0, expired: true, windowStart: now });
  });

  it('does not apply Docker Hub defaults to another registry until it reports a limit', () => {
    const now = 1_700_000_000;
    expect(allowanceFor(null, now, 100, { requireReported: true }))
      .toMatchObject({ allowance: 100, cap: null, limit: null, others: false });
    expect(allowanceFor({ window_start: now, window_sec: 21600, limit_count: 0, remaining: null, spent: 5, reserved: 0, limit_reported: 0 }, now, 100, { requireReported: true }))
      .toMatchObject({ allowance: 100, cap: null, limit: null });
    // A reported limit uses one third, like Docker Hub.
    expect(allowanceFor({ window_start: now, window_sec: 21600, limit_count: 30, remaining: 30, spent: 0, reserved: 0, limit_reported: 1 }, now, 100, { requireReported: true }))
      .toMatchObject({ allowance: 10, cap: 10, limit: 30 });
  });

  it('stops while a 429 backoff is still running', () => {
    const now = 1_700_000_000;
    expect(allowanceFor({ window_start: now, window_sec: 21600, limit_count: 0, remaining: null, spent: 0, reserved: 0, limit_reported: 0, backoff_until: now + 60 }, now, 100, { requireReported: true }))
      .toMatchObject({ allowance: 0, backoff: true, backoffUntil: now + 60 });
    expect(allowanceFor({ window_start: now, window_sec: 21600, limit_count: 0, remaining: null, spent: 0, reserved: 0, limit_reported: 0, backoff_until: now - 1 }, now, 100, { requireReported: true }))
      .toMatchObject({ allowance: 100, backoff: false });
  });

  it('reserves atomically, releases what a run did not use, and records headers and digests', async () => {
    type Row = { window_start: number; window_sec: number; limit_count: number; remaining: number | null; spent: number; reserved: number; limit_reported: number; backoff_until: number };
    const rows = new Map<string, Row>();
    const cache: { registry: string; ref: string; digest: string; checked_at: number }[] = [];
    const key = (r: string, l: string) => `${r}|${l}`;
    const query = async (sql: string, params: unknown[]) => {
      if (sql.startsWith('SELECT window_start')) {
        const row = rows.get(key(String(params[0]), String(params[1])));
        return { values: row ? [[row.window_start, row.window_sec, row.limit_count, row.remaining, row.spent, row.reserved, row.limit_reported, row.backoff_until]] : [] };
      }
      if (sql.startsWith('SELECT ref, digest')) {
        return { values: cache.filter(c => c.registry === params[0] && c.checked_at >= Number(params[1])).slice(0, Number(params[2])).map(c => [c.ref, c.digest, c.checked_at]) };
      }
      if (sql.startsWith('SELECT registry, login')) {
        return { values: Array.from(rows.entries()).map(([k, row]) => {
          const [registry, login] = k.split('|');
          return [registry, login, row.window_start, row.window_sec, row.limit_count, row.remaining, row.spent, row.reserved, 1_700_000_000, row.limit_reported, row.backoff_until];
        }) };
      }
      throw new Error(`unexpected query: ${sql}`);
    };
    const execute = async (sql: string, params: unknown[]) => {
      if (sql.startsWith('INSERT OR IGNORE')) {
        const k = key(String(params[0]), String(params[1]));
        if (!rows.has(k)) rows.set(k, { window_start: Number(params[2]), window_sec: Number(params[3]), limit_count: Number(params[4]), remaining: null, spent: 0, reserved: 0, limit_reported: 0, backoff_until: 0 });
        return { rows_affected: 1 };
      }
      if (sql.startsWith('UPDATE registry_budget SET window_start')) {
        const row = rows.get(key(String(params[2]), String(params[3])));
        if (row && row.window_start === Number(params[4])) Object.assign(row, { window_start: Number(params[0]), spent: 0, reserved: 0, remaining: null });
        return { rows_affected: 1 };
      }
      if (sql.startsWith('UPDATE registry_budget SET reserved = reserved +')) {
        const row = rows.get(key(String(params[2]), String(params[3])));
        if (row && (params[5] == null || row.spent + row.reserved + Number(params[4]) <= Number(params[5]))) {
          row.reserved += Number(params[0]);
          return { rows_affected: 1 };
        }
        return { rows_affected: 0 };
      }
      if (sql.startsWith('UPDATE registry_budget SET\n         reserved = MAX')) {
        const row = rows.get(key(String(params[8]), String(params[9])));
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
      if (sql.startsWith('DELETE FROM registry_budget')) {
        for (const k of Array.from(rows.keys())) if (k.split('|')[1] === params[0]) rows.delete(k);
        return { rows_affected: 1 };
      }
      throw new Error(`unexpected execute: ${sql}`);
    };
    const b = createRegistryBudget({ query, execute, now: () => 1_700_000_000 });
    const first = await b.reserve('docker.io', 'anonymous');
    const second = await b.reserve('docker.io', 'anonymous');
    const third = await b.reserve('docker.io', 'anonymous');
    expect([first.allowance, second.allowance, third.allowance]).toEqual([20, 13, 0]);

    await b.record({ registry: 'docker.io', login: 'anonymous', reserved: first.reserved, used: 2, limit: 100, windowSec: 21600, remaining: 90 });
    const mid = await b.reserve('docker.io', 'anonymous');
    expect(mid.allowance).toBe(18);
    await b.record({ registry: 'docker.io', login: 'anonymous', reserved: mid.reserved, used: 0, limit: 100, windowSec: 21600, remaining: 90 });
    await b.record({ registry: 'docker.io', login: 'anonymous', reserved: second.reserved, used: 0, limit: 100, windowSec: 21600, remaining: 90 });
    const fourth = await b.reserve('docker.io', 'anonymous');
    expect(fourth.allowance).toBe(20);
    await b.record({ registry: 'docker.io', login: 'anonymous', reserved: fourth.reserved, used: 0, limit: 100, windowSec: 21600, remaining: 50 });
    expect((await b.reserve('docker.io', 'anonymous')).allowance).toBe(0);

    await b.storeDigests([
      { registry: 'docker.io', ref: 'nginx:latest', digest: 'sha256:a', checkedAt: 1_699_999_900 },
      { registry: 'docker.io', ref: 'busybox:1.36', digest: 'sha256:b', checkedAt: 1_699_999_000 },
    ]);
    await b.storeDigests([{ registry: 'docker.io', ref: 'nginx:latest', digest: 'sha256:c', checkedAt: 1_699_999_950 }]);
    expect(await b.cached('docker.io', 1_699_999_500)).toEqual([{ ref: 'nginx:latest', digest: 'sha256:c', checkedAt: 1_699_999_950 }]);

    const ghcr = await b.reserve('ghcr.io', 'anonymous', 100, { requireReported: true });
    expect(ghcr).toMatchObject({ allowance: 100, cap: null, limit: null });
    const listed = await b.status();
    expect(listed.find((r: { registry: string }) => r.registry === 'docker.io')).toMatchObject({
      limit: 100, cap: 33, noLimit: false, idle: false,
    });
    expect(listed.find((r: { registry: string }) => r.registry === 'ghcr.io')).toMatchObject({
      limit: null, cap: null, noLimit: true, used: 0,
    });

    rows.get('docker.io|anonymous')!.window_start = 1_699_000_000;
    expect((await b.status()).find((r: { registry: string }) => r.registry === 'docker.io')).toMatchObject({
      used: 0, reserved: 0, remaining: null, idle: true,
    });

    await b.deleteLogin('anonymous');
    expect(await b.status()).toEqual([]);
  });
});
