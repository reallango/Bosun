import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateManifest, manifestToJson } from './package-manifest';
import { isSupportsEntry, supportsCovers, supportColumnValues, legacyFamilyOf } from './runtime/legacy-keys';
import { supportsPlatform } from '@/components/widgets/registry-loader';
import type { WidgetDefinition } from '@/types/widget';

const base = (supports: unknown, api = 26) => ({
  schema: 1, id: 'hello_pkg', name: 'Hello', version: '0.0.1', description: 'd', author: 'me', requires: { api },
  permissions: [{ id: 'hello_pkg.run', label: 'Run hello', description: 'Runs it', group: 'Hello', defaultLevel: 'admin', risk: 'low', scope: 'server' }],
  widgets: [{ type: 'hello_widget', display_name: 'Hello', description: 'x', default_size: { w: 4, h: 3 }, supports,
    spec: { version: 1, data: { source: 'snapshot', section: 'services', permission: 'hello_pkg.run' }, view: { type: 'text', text: '{x}' } } }],
});

describe('supports entries', () => {
  it('accepts platform ids and the two family selectors only', () => {
    expect(isSupportsEntry('linux')).toBe(true);
    expect(isSupportsEntry('freebsd')).toBe(true);
    expect(isSupportsEntry('family:posix')).toBe(true);
    expect(isSupportsEntry('family:powershell')).toBe(true);
    expect(isSupportsEntry('family:bsd')).toBe(false);
    expect(isSupportsEntry('family:')).toBe(false);
    expect(isSupportsEntry('Linux')).toBe(false);
    expect(isSupportsEntry(5)).toBe(false);
  });

  it('a list covers an id directly or through its family; no list covers everything', () => {
    expect(supportsCovers(['linux'], 'linux', 'posix')).toBe(true);
    expect(supportsCovers(['linux'], 'freebsd', 'posix')).toBe(false);
    expect(supportsCovers(['family:posix'], 'freebsd', 'posix')).toBe(true);
    expect(supportsCovers(['family:posix'], 'windows', 'powershell')).toBe(false);
    expect(supportsCovers(['family:posix'], 'unknown', null)).toBe(false);
    expect(supportsCovers(undefined, 'anything', null)).toBe(true);
  });

  it('keeps the two old columns in step with a family selector', () => {
    expect(supportColumnValues(['family:posix'])).toEqual([1, 0]);
    expect(supportColumnValues(['family:powershell'])).toEqual([0, 1]);
    expect(supportColumnValues(['family:posix', 'family:powershell'])).toEqual([1, 1]);
    expect(legacyFamilyOf('linux')).toBe('posix');
    expect(legacyFamilyOf('windows')).toBe('powershell');
    expect(legacyFamilyOf('freebsd')).toBeNull();
  });

  it('a manifest may use a selector at API level 26, and exports it unchanged', () => {
    const r = validateManifest(base(['family:posix']));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.widgets[0].supports).toEqual(['family:posix']);
    const again = validateManifest(manifestToJson(r.value));
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.value.widgets[0].supports).toEqual(['family:posix']);
  });

  it('refuses an unknown selector, a duplicate, and a selector below level 26', () => {
    expect(validateManifest(base(['family:bsd'])).ok).toBe(false);
    expect(validateManifest(base(['family:posix', 'family:posix'])).ok).toBe(false);
    expect(validateManifest(base(['family:posix'], 24)).ok).toBe(false);
  });

  it('the widget picker offers a selector widget on every OS of that family', () => {
    const def = (supports: string[]) => ({ type: 'x', supports } as unknown as WidgetDefinition);
    expect(supportsPlatform(def(['family:posix']), 'linux')).toBe(true);
    expect(supportsPlatform(def(['family:posix']), 'windows')).toBe(false);
    expect(supportsPlatform(def(['family:powershell']), 'windows')).toBe(true);
    expect(supportsPlatform(def(['linux']), 'windows')).toBe(false);
  });
});

describe('the bundled widget packages declare their operating systems', () => {
  const dir = path.join(process.cwd(), 'widgets');
  const packages = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory())
    .map(e => ({ id: e.name, manifest: JSON.parse(fs.readFileSync(path.join(dir, e.name, 'manifest.json'), 'utf8')) }));

  it('lists every package', () => expect(packages.length).toBeGreaterThanOrEqual(13));

  for (const { id, manifest } of packages) {
    it(`${id} has a supports list and requires API 26`, () => {
      expect(manifest.requires?.api).toBeGreaterThanOrEqual(26);
      for (const w of manifest.widgets) {
        expect(Array.isArray(w.supports) && w.supports.length > 0, `${id}/${w.type} supports`).toBe(true);
        expect(w.supports.every(isSupportsEntry)).toBe(true);
        expect(w.supports_linux).toBeUndefined();
        expect(w.supports_windows).toBeUndefined();
      }
    });
  }

  it('a widget that runs scripts or commands names its platform ids; only section-reading widgets use a family', () => {
    for (const { id, manifest } of packages) {
      for (const w of manifest.widgets) {
        const spec = w.spec ?? {};
        const runs = Object.keys(spec.scripts ?? {}).length > 0 || (spec.actions ?? []).length > 0;
        const family = (w.supports as string[]).some(s => s.startsWith('family:'));
        if (runs && id !== 'cpu_memory') expect(family, `${id}/${w.type}`).toBe(false);
      }
    }
  });
});
