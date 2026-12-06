import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * Next.js bundles the instrumentation hook and each API route separately, so the loader and the adapter module exist
 * more than once in the web process. The installed packages must be visible to every copy.
 */
import fs from 'fs';
import path from 'path';

/** The FreeBSD sample as an installed row (a valid third-party package, with its files). */
const dir = path.join(process.cwd(), 'os/freebsd');
const walk = (rel = ''): string[] => fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
  .flatMap(e => (e.isDirectory() ? walk(path.join(rel, e.name)) : [path.join(rel, e.name)]));
const row = () => ({
  id: 'openbsd', version: '1.0.2', source: 'upload', protected: 0,
  manifest: JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, 'os.json'), 'utf8')), id: 'openbsd', name: 'OpenBSD' }),
  files: JSON.stringify(Object.fromEntries(walk().filter(f => f !== 'os.json' && f !== 'README.md').map(f => [f.split(path.sep).join('/'), fs.readFileSync(path.join(dir, f), 'utf8')]))),
});

describe('the OS package state is shared by every copy of the loader', () => {
  beforeEach(() => { vi.resetModules(); });

  it('a second copy of the module sees what the first one refreshed', async () => {
    const first = await import('./loader.js');
    first.clearInstalledSource();
    vi.resetModules();
    const second = await import('./loader.js');
    expect(second).not.toBe(first);
    first.setInstalledSource([row()]);
    expect(second.getInstalledGeneration()).toBe(first.getInstalledGeneration());
    first.clearInstalledSource();
  });

  it('a second copy of the adapter module rebuilds its adapters when the first copy changes the installed set', async () => {
    const loaderA = await import('./loader.js');
    loaderA.clearInstalledSource();
    const adapterA = await import('./adapter.js');
    vi.resetModules();
    const adapterB = await import('./adapter.js');
    expect(adapterB).not.toBe(adapterA);
    const before = adapterB.adaptersById();
    expect(before.has('openbsd')).toBe(false);
    loaderA.setInstalledSource([row()]);
    expect(adapterB.adaptersById().has('openbsd')).toBe(true);
    loaderA.clearInstalledSource();
    expect(adapterB.adaptersById().has('openbsd')).toBe(false);
  });
});
