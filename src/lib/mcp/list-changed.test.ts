import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  packages: [{ id: 'docker', version: '1.0.0', content_hash: 'hash-a' }],
  widgets: [{ type: 'docker', display_name: 'Docker', enabled: 1 }],
}));

const query = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db/rqlite-client', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/db/rqlite-client')>();
  return { ...actual, rqlite: { ...actual.rqlite, query } };
});

import {
  addCatalogStream,
  catalogFingerprint,
  catalogStreamStats,
  CATALOG_COALESCE_MS,
  CATALOG_POLL_MS,
  checkCatalog,
  markCatalogChanged,
  MAX_STREAMS_PER_NODE,
  MAX_STREAMS_PER_PRINCIPAL,
  resetCatalogNotificationsForTests,
} from './list-changed';

beforeEach(() => {
  vi.useFakeTimers();
  state.packages = [{ id: 'docker', version: '1.0.0', content_hash: 'hash-a' }];
  state.widgets = [{ type: 'docker', display_name: 'Docker', enabled: 1 }];
  query.mockReset();
  query.mockImplementation(async (sql: string) => {
    if (String(sql).includes('FROM widget_packages')) {
      return {
        columns: ['id', 'version', 'content_hash'],
        types: [],
        values: state.packages.map(p => [p.id, p.version, p.content_hash]),
      };
    }
    return {
      columns: ['type', 'display_name', 'enabled'],
      types: [],
      values: state.widgets.map(w => [w.type, w.display_name, w.enabled]),
    };
  });
  resetCatalogNotificationsForTests();
});

afterEach(() => {
  resetCatalogNotificationsForTests();
  vi.useRealTimers();
});

describe('catalogFingerprint', () => {
  it('hashes the catalog inputs and changes when a package changes', async () => {
    const first = await catalogFingerprint();
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(await catalogFingerprint()).toBe(first);

    state.packages = [{ id: 'docker', version: '1.1.0', content_hash: 'hash-b' }];
    const second = await catalogFingerprint();
    expect(second).not.toBe(first);

    state.packages = [{ id: 'docker', version: '1.1.0', content_hash: 'hash-b' }];
    state.widgets = [{ type: 'docker', display_name: 'Docker', enabled: 0 }];
    expect(await catalogFingerprint()).not.toBe(second);
  });

  it('returns null when the database cannot be read', async () => {
    query.mockRejectedValue(new Error('no leader'));
    expect(await catalogFingerprint()).toBeNull();
  });
});

describe('catalog notifications', () => {
  it('takes the current catalog as the baseline when the first stream opens', async () => {
    const send = vi.fn();
    const reg = addCatalogStream('user-1', send);
    expect(reg.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    markCatalogChanged();
    await vi.advanceTimersByTimeAsync(CATALOG_COALESCE_MS);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends one notification to every open stream when the catalog changes', async () => {
    const first = vi.fn();
    const second = vi.fn();
    addCatalogStream('user-1', first);
    addCatalogStream('user-2', second);
    await vi.advanceTimersByTimeAsync(0);

    state.packages = [{ id: 'docker', version: '1.1.0', content_hash: 'hash-b' }];
    markCatalogChanged();
    await vi.advanceTimersByTimeAsync(CATALOG_COALESCE_MS);

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('coalesces a burst of changes into one notification per stream', async () => {
    const send = vi.fn();
    addCatalogStream('user-1', send);
    await vi.advanceTimersByTimeAsync(0);

    state.packages = [{ id: 'docker', version: '1.1.0', content_hash: 'hash-b' }];
    markCatalogChanged();
    markCatalogChanged();
    state.packages = [{ id: 'docker', version: '1.2.0', content_hash: 'hash-c' }];
    markCatalogChanged();
    await vi.advanceTimersByTimeAsync(CATALOG_COALESCE_MS);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it('notices a change made elsewhere through the poll while a stream is open', async () => {
    const send = vi.fn();
    addCatalogStream('user-1', send);
    await vi.advanceTimersByTimeAsync(0);

    state.widgets = [{ type: 'docker', display_name: 'Docker', enabled: 0 }];
    await vi.advanceTimersByTimeAsync(CATALOG_POLL_MS);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stops notifying a released stream', async () => {
    const send = vi.fn();
    const reg = addCatalogStream('user-1', send);
    if (!reg.ok) throw new Error('stream was refused');
    await vi.advanceTimersByTimeAsync(0);
    reg.release();
    expect(catalogStreamStats().total).toBe(0);

    state.packages = [{ id: 'docker', version: '2.0.0', content_hash: 'hash-z' }];
    markCatalogChanged();
    await vi.advanceTimersByTimeAsync(CATALOG_COALESCE_MS);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps a failing stream from blocking the others', async () => {
    const broken = vi.fn(() => { throw new Error('closed'); });
    const working = vi.fn();
    addCatalogStream('user-1', broken);
    addCatalogStream('user-2', working);
    await vi.advanceTimersByTimeAsync(0);

    state.packages = [{ id: 'docker', version: '1.1.0', content_hash: 'hash-b' }];
    await checkCatalog();
    expect(working).toHaveBeenCalledTimes(1);
  });
});

describe('stream caps', () => {
  it('refuses more than the per-principal cap and lets another principal in', () => {
    for (let i = 0; i < MAX_STREAMS_PER_PRINCIPAL; i++) {
      expect(addCatalogStream('user-1', vi.fn()).ok).toBe(true);
    }
    expect(addCatalogStream('user-1', vi.fn())).toEqual({ ok: false, reason: 'principal' });
    expect(addCatalogStream('user-2', vi.fn()).ok).toBe(true);
    expect(catalogStreamStats()).toEqual({ total: MAX_STREAMS_PER_PRINCIPAL + 1, principals: 2 });
  });

  it('refuses more than the per-node cap', () => {
    let added = 0;
    while (added < MAX_STREAMS_PER_NODE) {
      const reg = addCatalogStream(`user-${added}`, vi.fn());
      if (!reg.ok) break;
      added++;
    }
    expect(added).toBe(MAX_STREAMS_PER_NODE);
    expect(addCatalogStream('one-more', vi.fn())).toEqual({ ok: false, reason: 'node' });
  });

  it('releases the slot on release', () => {
    const regs = [];
    for (let i = 0; i < MAX_STREAMS_PER_PRINCIPAL; i++) {
      const reg = addCatalogStream('user-1', vi.fn());
      if (!reg.ok) throw new Error('stream was refused');
      regs.push(reg);
    }
    regs[0].release();
    regs[0].release();
    expect(catalogStreamStats().total).toBe(MAX_STREAMS_PER_PRINCIPAL - 1);
    expect(addCatalogStream('user-1', vi.fn()).ok).toBe(true);
  });
});
