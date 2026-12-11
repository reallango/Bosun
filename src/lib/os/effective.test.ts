import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

// The loader, adapter and registry are CommonJS: require them so the test shares the one module instance the
// poller and ws-server use (an ESM import would load a second copy with its own installed-package state).
const nodeRequire = createRequire(import.meta.url);
const {
  loadOsPackages, readOsFile, setInstalledSource, clearInstalledSource, refreshInstalled,
} = nodeRequire('./loader') as typeof import('./loader');
const { getAdapter } = nodeRequire('./registry') as typeof import('./registry');

const repoOsDir = path.join(process.cwd(), 'os');
const linuxManifest = (): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(repoOsDir, 'linux', 'os.json'), 'utf8'));

function row(id: string, version: string, manifest: unknown, extra: Record<string, unknown> = {}) {
  return { id, version, source: 'bundled', manifest: typeof manifest === 'string' ? manifest : JSON.stringify(manifest), files: '{}', protected: 1, ...extra };
}

const byId = (id: string) => loadOsPackages().find(p => p.id === id)!;

afterEach(() => {
  clearInstalledSource();
});

describe('effective OS packages', () => {
  it('uses a higher installed version over the image copy', () => {
    expect(getAdapter('linux').manifest.version).toBe('1.1.0');
    const manifest = { ...linuxManifest(), version: '1.2.0' };
    setInstalledSource([row('linux', '1.2.0', manifest)]);
    const pkg = byId('linux');
    expect(pkg.source).toBe('db');
    expect(pkg.installed).toBe(true);
    expect(pkg.protected).toBe(true);
    expect(pkg.manifest.version).toBe('1.2.0');
    expect(pkg.fallbackReason).toBeNull();
    expect(getAdapter('linux').manifest.version).toBe('1.2.0');
  });

  it('falls back to the image copy when the installed version needs a newer OS API level', () => {
    const manifest = { ...linuxManifest(), version: '1.2.0', requires: { api: 99 } };
    setInstalledSource([row('linux', '1.2.0', manifest)]);
    const pkg = byId('linux');
    expect(pkg.source).toBe('image');
    expect(pkg.manifest.version).toBe('1.1.0');
    expect(pkg.fallbackReason).toBe('needs OS API level 99');
  });

  it('falls back to the image copy when the installed manifest is invalid', () => {
    setInstalledSource([row('linux', '1.2.0', '{not json')]);
    const pkg = byId('linux');
    expect(pkg.source).toBe('image');
    expect(pkg.fallbackReason).toMatch(/failed validation/);
  });

  it('never downgrades a built-in to an older installed version', () => {
    const manifest = { ...linuxManifest(), version: '0.9.0' };
    setInstalledSource([row('linux', '0.9.0', manifest)]);
    const pkg = byId('linux');
    expect(pkg.source).toBe('image');
    expect(pkg.manifest.version).toBe('1.1.0');
    expect(pkg.fallbackReason).toMatch(/older than the image/);
  });

  it('keeps the last known good set when a refresh fails', async () => {
    const manifest = { ...linuxManifest(), version: '1.2.0' };
    setInstalledSource([row('linux', '1.2.0', manifest)]);
    await refreshInstalled(async () => { throw new Error('rqlite down'); });
    expect(byId('linux').source).toBe('db');
    expect(byId('linux').manifest.version).toBe('1.2.0');
  });

  it('shows a third-party id only while the DB row is present', () => {
    expect(loadOsPackages().map(p => p.id)).toEqual(['freebsd', 'linux', 'unraid', 'windows']);
    const base = linuxManifest() as { collector: object };
    // A third-party package may only name the canonical normalizer (phase 4).
    const manifest = { ...base, id: 'openbsd', name: 'OpenBSD', version: '2.0.0', collector: { ...base.collector, normalizer: 'canonical' } };
    setInstalledSource([row('openbsd', '2.0.0', manifest, { source: 'upload', protected: 0 })]);
    const pkg = byId('openbsd');
    expect(pkg.source).toBe('db');
    expect(pkg.protected).toBe(false);
    expect(pkg.fallbackReason).toBeNull();
    clearInstalledSource();
    expect(loadOsPackages().map(p => p.id)).toEqual(['freebsd', 'linux', 'unraid', 'windows']);
  });

  it('reads files from the installed copy, not the image folder', () => {
    const manifest = { ...linuxManifest(), version: '1.2.0' };
    setInstalledSource([row('linux', '1.2.0', manifest, { files: JSON.stringify({ 'probes/stat.sh': 'echo from-db\n' }) })]);
    expect(readOsFile('linux', 'probes/stat.sh')).toBe('echo from-db\n');
    expect(() => readOsFile('linux', '../os.json')).toThrow();
  });
});
