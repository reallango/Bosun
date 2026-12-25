import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateManifest, manifestToJson } from './package-manifest';
import { reservedPackageNames } from './system-packages';

const stored = vi.hoisted(() => ({ manifest: '' }));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: async () => ({}) },
  rowsToObjects: () => [{ id: 'files', name: 'Files', manifest: stored.manifest }],
}));

const root = path.join(process.cwd(), 'widgets');
const packages = fs.readdirSync(root).filter(id => !id.startsWith('_') && fs.existsSync(path.join(root, id, 'manifest.json')));
const read = (id: string) => JSON.parse(fs.readFileSync(path.join(root, id, 'manifest.json'), 'utf8'));
const parse = (raw: unknown) => {
  const { types, ids } = reservedPackageNames();
  return validateManifest(raw, { reservedTypes: types, reservedIds: ids });
};

describe('a stored package manifest', () => {
  it.each(packages)('%s is accepted when read back', id => {
    const first = parse(read(id));
    if (!first.ok) throw new Error(first.error);
    const again = parse(JSON.parse(JSON.stringify(manifestToJson(first.value))));
    if (!again.ok) throw new Error(again.error);
    expect(again.value.widgets.map(w => w.columns)).toEqual(first.value.widgets.map(w => w.columns));
  });

  it('is still listed when an earlier version saved both min_size and min_sizes', async () => {
    const raw = read('files');
    raw.widgets[0].min_size = raw.widgets[0].min_sizes[0];
    stored.manifest = JSON.stringify(raw);
    const { listInstalledPackages } = await import('./package-store');
    expect((await listInstalledPackages()).map(p => p.id)).toEqual(['files']);
  });
});
