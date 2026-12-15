import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadOsPackages, readOsFile, validateOsManifest, clearOsPackagesCache } from './loader';
import { getAdapter, findAdapter, hasAdapter, listAdapters, clearAdapterCache, UnknownPlatformError } from './registry';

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
  it('loads and validates every built-in manifest', () => {
    const packages = loadOsPackages(repoOsDir);
    expect(packages.map(p => p.id)).toEqual(['freebsd', 'linux', 'unraid', 'windows']);
    for (const pkg of packages) {
      // The image copy is already merged, so the stored-row path validates it without a parent lookup.
      const checked = validateOsManifest(pkg.manifest, { resolved: true });
      expect(checked.ok).toBe(true);
      // FreeBSD is bundled too (1.3.2, needs OS API level 3 for the elevation list); Unraid is 1.2.0 / level 5; Linux
      // and Windows are 1.1.0 / level 1.
      // Unraid extends Linux and needs level 5 (extends plus provisioning.mode "package").
      const expectedVersion = pkg.id === 'freebsd' ? '1.3.2' : pkg.id === 'unraid' ? '1.2.0' : '1.1.0';
      const expectedApi = pkg.id === 'freebsd' ? 3 : pkg.id === 'unraid' ? 5 : 1;
      expect(pkg.manifest.version).toBe(expectedVersion);
      expect(pkg.manifest.requires.api).toBe(expectedApi);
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
    const dir = tempPackage('freebsd', { ...baseManifest(), id: 'freebsd', family: 'posix', requires: { api: 6 } });
    expect(() => loadOsPackages(dir)).toThrow(/needs a newer Bosun/);
  });

  it('accepts a package that needs OS API level 3 (the load section and provisioning elevation)', () => {
    const dir = tempPackage('freebsd', { ...baseManifest(), id: 'freebsd', family: 'posix', requires: { api: 3 } });
    expect(() => loadOsPackages(dir)).not.toThrow(/needs a newer Bosun/);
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

  it('defaults empty values to Linux', () => {
    expect(getAdapter(undefined).id).toBe('linux');
    expect(getAdapter(null).id).toBe('linux');
    expect(getAdapter('').id).toBe('linux');
  });

  it('throws UnknownPlatformError for an id that is not installed', () => {
    expect(() => getAdapter('openbsd')).toThrow(UnknownPlatformError);
    try {
      getAdapter('openbsd');
      throw new Error('expected getAdapter to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(UnknownPlatformError);
      expect((error as UnknownPlatformError).code).toBe('UNKNOWN_PLATFORM');
      expect((error as Error).message).toBe('Unknown platform "openbsd": install its OS package');
    }
  });

  it('findAdapter returns null for an unknown id and the default adapter for an empty one', () => {
    expect(findAdapter('openbsd')).toBeNull();
    expect(findAdapter(undefined)?.id).toBe('linux');
    expect(findAdapter(null)?.id).toBe('linux');
    expect(findAdapter('')?.id).toBe('linux');
    expect(hasAdapter('openbsd')).toBe(false);
    expect(hasAdapter('windows')).toBe(true);
  });

  it('lists every built-in adapter', () => {
    expect(listAdapters().map(a => a.id)).toEqual(['freebsd', 'linux', 'unraid', 'windows']);
  });
});
