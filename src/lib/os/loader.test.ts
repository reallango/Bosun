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
  it('loads and validates both built-in manifests', () => {
    const packages = loadOsPackages(repoOsDir);
    expect(packages.map(p => p.id)).toEqual(['linux', 'windows']);
    for (const pkg of packages) {
      const checked = validateOsManifest(pkg.manifest);
      expect(checked.ok).toBe(true);
      expect(pkg.manifest.version).toBe('1.1.0');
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
    const dir = tempPackage('freebsd', { ...baseManifest(), id: 'freebsd', family: 'posix', requires: { api: 4 } });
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
    expect(() => getAdapter('freebsd')).toThrow(UnknownPlatformError);
    try {
      getAdapter('freebsd');
      throw new Error('expected getAdapter to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(UnknownPlatformError);
      expect((error as UnknownPlatformError).code).toBe('UNKNOWN_PLATFORM');
      expect((error as Error).message).toBe('Unknown platform "freebsd": install its OS package');
    }
  });

  it('findAdapter returns null for an unknown id and the default adapter for an empty one', () => {
    expect(findAdapter('freebsd')).toBeNull();
    expect(findAdapter(undefined)?.id).toBe('linux');
    expect(findAdapter(null)?.id).toBe('linux');
    expect(findAdapter('')?.id).toBe('linux');
    expect(hasAdapter('freebsd')).toBe(false);
    expect(hasAdapter('windows')).toBe(true);
  });

  it('lists both built-in adapters', () => {
    expect(listAdapters().map(a => a.id)).toEqual(['linux', 'windows']);
  });
});
