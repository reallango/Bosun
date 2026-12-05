import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { validateCollectorSection } from './manifest-collector';

const repoOsDir = path.join(process.cwd(), 'os');
const baseManifest = (id: 'linux' | 'windows') => JSON.parse(fs.readFileSync(path.join(repoOsDir, id, 'os.json'), 'utf8'));

describe('collector section validation', () => {
  it('accepts both built-in manifests (with no ctx and with a bundled source)', () => {
    for (const id of ['linux', 'windows'] as const) {
      const manifest = baseManifest(id);
      expect(validateCollectorSection(manifest)).toBeNull();
      expect(validateCollectorSection(manifest, { source: 'bundled' })).toBeNull();
      expect(validateCollectorSection(manifest, { source: 'image' })).toBeNull();
    }
  });

  it('rejects an unknown normalizer', () => {
    const manifest = { ...baseManifest('linux'), collector: { ...baseManifest('linux').collector, normalizer: 'nope' } };
    expect(validateCollectorSection(manifest)).toMatch(/collector\.normalizer must be one of/);
  });

  it('rejects the first-party normalizers for a non-bundled source', () => {
    const linux = baseManifest('linux');
    const windows = baseManifest('windows');
    expect(validateCollectorSection(linux, { source: 'import' })).toMatch(/only available to bundled/);
    expect(validateCollectorSection(windows, { source: 'third-party' })).toMatch(/only available to bundled/);
  });

  it('allows canonical for any source', () => {
    const manifest = { ...baseManifest('linux'), collector: { ...baseManifest('linux').collector, normalizer: 'canonical' } };
    expect(validateCollectorSection(manifest, { source: 'import' })).toBeNull();
  });

  it('rejects an unsafe probe file path', () => {
    const base = baseManifest('linux');
    for (const probes of ['../probes.sh', '/etc/passwd', 'collect/../../x', '']) {
      const manifest = { ...base, collector: { ...base.collector, probes } };
      expect(validateCollectorSection(manifest), probes).toMatch(/collector\.probes/);
    }
  });

  it('requires tiers with a name, probes and a period', () => {
    const base = baseManifest('linux');
    expect(validateCollectorSection({ collector: { ...base.collector, tiers: [] } })).toMatch(/non-empty/);
    expect(validateCollectorSection({ collector: { ...base.collector, tiers: [{ probes: ['stat'], periodMs: 0 }] } })).toMatch(/needs a name/);
    expect(validateCollectorSection({ collector: { ...base.collector, tiers: [{ name: 'fast', probes: ['stat'] }] } })).toMatch(/periodMs/);
  });
});
