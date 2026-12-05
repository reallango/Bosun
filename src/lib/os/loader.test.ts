import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadOsPackages, readOsFile, validateOsManifest, clearOsPackagesCache } from './loader';
import { getAdapter, listAdapters, clearAdapterCache } from './registry';

const repoOsDir = path.join(process.cwd(), 'os');
const tempDirs: string[] = [];

function tempPackage(id: string, manifest: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-os-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, id));
  fs.writeFileSync(path.join(dir, id, 'os.json'), JSON.stringify(manifest));
  return dir;
}

const baseManifest = () => JSON.parse(fs.readFileSync(path.join(repoOsDir, 'linux', 'os.json'), 'utf8'));

afterEach(() => {
  clearOsPackagesCache();
  clearAdapterCache();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('OS packages load from the image', () => {
  it('loads and validates both built-in manifests', () => {
    const packages = loadOsPackages(repoOsDir);
    expect(packages.map(p => p.id)).toEqual(['linux', 'windows']);
    for (const pkg of packages) {
      const checked = validateOsManifest(pkg.manifest);
      expect(checked.ok).toBe(true);
      expect(pkg.manifest.version).toBe('1.0.0');
      expect(pkg.manifest.requires.api).toBe(1);
      expect(pkg.manifest.collector.tiers.length).toBeGreaterThan(0);
      expect(pkg.manifest.terminal.banner).toContain('Connected to server');
    }
  });

  it('rejects a package with an unknown family', () => {
    const dir = tempPackage('freebsd', { ...baseManifest(), id: 'freebsd', family: 'bsd' });
    expect(() => loadOsPackages(dir)).toThrow(/family must be posix or powershell/);
  });

  it('rejects an invalid id', () => {
    const dir = tempPackage('freebsd', { ...baseManifest(), id: 'FreeBSD', family: 'posix' });
    expect(() => loadOsPackages(dir)).toThrow(/id must match/);
  });

  it('rejects a package that needs a newer OS API level', () => {
    const dir = tempPackage('freebsd', { ...baseManifest(), id: 'freebsd', family: 'posix', requires: { api: 2 } });
    expect(() => loadOsPackages(dir)).toThrow(/needs a newer Bosun/);
  });

  it('rejects a folder whose manifest id does not match its name', () => {
    const dir = tempPackage('freebsd', { ...baseManifest(), id: 'openbsd', family: 'posix' });
    expect(() => loadOsPackages(dir)).toThrow(/manifest id is "openbsd"/);
  });

  it('readOsFile refuses paths outside the package', () => {
    for (const unsafe of ['../x', '/etc/passwd', './x', 'a/../../x', '']) {
      expect(() => readOsFile('linux', unsafe, repoOsDir), unsafe).toThrow();
    }
  });
});

describe('the adapter registry', () => {
  it('returns the matching built-in adapter', () => {
    expect(getAdapter('windows').id).toBe('windows');
    expect(getAdapter('linux').id).toBe('linux');
    expect(getAdapter('windows').manifest.name).toBe('Windows');
    expect(getAdapter('linux').manifest.name).toBe('Linux');
  });

  it('temporarily treats every other value as Linux (phase 1 replaces this)', () => {
    expect(getAdapter('freebsd').id).toBe('linux');
    expect(getAdapter(undefined).id).toBe('linux');
    expect(getAdapter(null).id).toBe('linux');
    expect(getAdapter('').id).toBe('linux');
  });

  it('lists both built-in adapters', () => {
    expect(listAdapters().map(a => a.id)).toEqual(['linux', 'windows']);
  });
});
