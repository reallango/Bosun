import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  runs: [] as string[],
  executes: [] as Array<{ sql: string; params: unknown[] }>,
  results: {} as Record<string, { os: Record<string, unknown>; platform: string | null }>,
  installed: new Set(['linux', 'freebsd', 'unraid', 'windows']),
}));

vi.mock('../db/rqlite-client', () => ({ rqlite: { execute: async (sql: string, params: unknown[]) => { h.executes.push({ sql, params }); return {}; } } }));
vi.mock('../os/registry', () => ({ findAdapter: (id: string) => (h.installed.has(id) ? { id } : null) }));
vi.mock('../os/web', () => ({
  getWebAdapter: (platform?: string | null) => ({
    detect: async () => { const id = platform || 'linux'; h.runs.push(id); return h.results[id]; },
  }),
}));

import { detectServerOs } from './detect';

const os = (os_type: string, extra: Record<string, unknown> = {}) => ({
  os_type, os_version: '1', os_codename: '', kernel_version: 'k', cpu_model: 'Unknown', cpu_cores: 1, total_ram_mb: 0, ...extra,
});
const stored = () => h.executes.at(-1)!.params;

describe('detectServerOs', () => {
  beforeEach(() => { h.runs.length = 0; h.executes.length = 0; h.results = {}; });

  it('switches a new server that is really FreeBSD to the freebsd package and detects again with its script', async () => {
    h.results.linux = { os: os('freebsd'), platform: null };
    h.results.freebsd = { os: os('freebsd', { cpu_model: 'Intel', cpu_cores: 2, total_ram_mb: 2009 }), platform: null };
    const r = await detectServerOs('s1', { platform: 'linux' }, {} as never);
    expect(h.runs).toEqual(['linux', 'freebsd']);
    expect(r.cpu_cores).toBe(2);
    expect(stored().slice(0, 4)).toEqual(['freebsd', 'freebsd', '1', '']);
    expect(stored()[5]).toBe('Intel');
  });

  it('treats an empty stored platform as linux', async () => {
    h.results.linux = { os: os('freebsd'), platform: null };
    h.results.freebsd = { os: os('freebsd'), platform: null };
    await detectServerOs('s1', { platform: null }, {} as never);
    expect(stored()[0]).toBe('freebsd');
  });

  it('switches a new server that is really Unraid to the unraid package and detects again with its script', async () => {
    h.results.linux = { os: os('unraid'), platform: null };
    h.results.unraid = { os: os('unraid', { cpu_model: 'AMD', cpu_cores: 4 }), platform: null };
    const r = await detectServerOs('s1', { platform: 'linux' }, {} as never);
    expect(h.runs).toEqual(['linux', 'unraid']);
    expect(r.cpu_cores).toBe(4);
    expect(stored().slice(0, 2)).toEqual(['unraid', 'unraid']);
  });

  it.each(['ubuntu', 'debian', 'generic', ''])('keeps a %s host on linux (a flavour, not a package)', async type => {
    h.results.linux = { os: os(type), platform: null };
    await detectServerOs('s1', { platform: 'linux' }, {} as never);
    expect(h.runs).toEqual(['linux']);
    expect(stored()[0]).toBeNull();
  });

  it('does not touch a server that already has the right platform', async () => {
    h.results.freebsd = { os: os('freebsd'), platform: null };
    await detectServerOs('s1', { platform: 'freebsd' }, {} as never);
    expect(h.runs).toEqual(['freebsd']);
    expect(stored()[0]).toBeNull();
  });

  it('keeps the first answer when the second detection disagrees', async () => {
    h.results.linux = { os: os('freebsd'), platform: null };
    h.results.freebsd = { os: os('generic'), platform: null };
    await detectServerOs('s1', { platform: 'linux' }, {} as never);
    expect(stored()[0]).toBeNull();
    expect(stored()[1]).toBe('freebsd');
  });

  it('still lets a package correct its own platform (Windows)', async () => {
    h.results.linux = { os: os('windows'), platform: 'windows' };
    await detectServerOs('s1', { platform: 'linux' }, {} as never);
    expect(h.runs).toEqual(['linux']);
    expect(stored()[0]).toBe('windows');
  });
});
