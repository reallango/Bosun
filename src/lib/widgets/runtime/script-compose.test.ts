import { describe, it, expect } from 'vitest';
import { validateWidgetSpec } from './spec';
import { composeScript, includePathsFor } from './script-compose';
import { validateManifest, validateFiles, validateScriptFiles, scriptFilesOf, manifestToJson } from '@/lib/widgets/package-manifest';
import { reviewPackage } from '@/lib/widgets/runtime/review';
import { scriptSource } from '@/lib/collect/package-state';
import { readZip, writeZip } from '@/lib/widgets/zip';

const base = (): any => ({
  version: 2,
  data: { source: 'snapshot', section: 'services', permission: 'dk.view' },
  scripts: { a: { as: 'service', linux: 'scripts/a.sh' } },
  view: { type: 'text', text: 'x' },
});
const check = (mutate: (s: any) => void) => { const s = base(); mutate(s); return validateWidgetSpec(s, ['dk.view', 'dk.run'], 'dk'); };

const manifest = () => {
  const raw = {
    schema: 1, id: 'lib_pkg', name: 'Library', version: '1.0.0', description: '', author: 'me',
    requires: { api: 19 },
    permissions: [{ id: 'lib_pkg.view', label: 'View', description: 'Sees it', group: 'Library', defaultLevel: 'viewer', risk: 'low', scope: 'server' }],
    widgets: [{
      type: 'lib_widget', display_name: 'Library', description: 'x', default_size: { w: 4, h: 3 },
      spec: {
        version: 2,
        data: { source: 'snapshot', section: 'services', permission: 'lib_pkg.view' },
        scripts: { run: { as: 'service', linux: 'scripts/run.sh', include: { linux: ['scripts/lib/shared.sh'] } } },
        view: { type: 'text', text: 'x' },
      },
    }],
  };
  const v = validateManifest(raw);
  if (!v.ok) throw new Error(v.error);
  return v.value;
};

describe('script include validation', () => {
  it('accepts package-relative fragment lists for a platform the script exists on', () => {
    const r = check(s => { s.scripts.a.include = { linux: ['scripts/lib/one.sh', 'scripts/lib/two.sh'] }; });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.scripts?.a.include).toEqual({ linux: ['scripts/lib/one.sh', 'scripts/lib/two.sh'] });
  });

  it('rejects anything that is not a relative package file with the platform extension', () => {
    expect(check(s => { s.scripts.a.include = ['scripts/lib/one.sh']; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.include = { linux: [] }; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.include = { linux: ['/etc/one.sh'] }; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.include = { linux: ['../one.sh'] }; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.include = { linux: ['scripts/./one.sh'] }; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.include = { linux: ['scripts/one.ps1'] }; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.include = { linux: ['scripts/one.sh', 'scripts/one.sh'] }; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.include = { windows: ['scripts/one.ps1'] }; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.include = { other: ['scripts/one.sh'] }; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.include = { linux: Array.from({ length: 9 }, (_, i) => `scripts/${i}.sh`) }; }).ok).toBe(false);
  });

  it('rejects nested includes', () => {
    const r = check(s => {
      s.scripts.a.include = { linux: ['scripts/b.sh'] };
      s.scripts.b = { as: 'service', linux: 'scripts/b.sh', include: { linux: ['scripts/lib/fragment.sh'] } };
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/nested/);
  });

  it('reads the list for a platform', () => {
    expect(includePathsFor({ include: { linux: ['a.sh'] } }, 'linux')).toEqual(['a.sh']);
    expect(includePathsFor({ include: { windows: ['a.ps1'] } }, 'linux')).toEqual([]);
    expect(includePathsFor({}, 'linux')).toEqual([]);
  });
});

describe('script composition', () => {
  it('prepends fragments in order after the shebang', () => {
    expect(composeScript('#!/bin/sh\nbody\n', ['# one\n', '# two\n'])).toBe('#!/bin/sh\n# one\n# two\nbody\n');
  });

  it('uses the first comment line when there is no shebang, and the start otherwise', () => {
    expect(composeScript('# header\nbody\n', ['# fragment\n'])).toBe('# header\n# fragment\nbody\n');
    expect(composeScript('body\n', ['# fragment\n'])).toBe('# fragment\nbody\n');
  });

  it('adds the missing final newline of a fragment', () => {
    expect(composeScript('#!/bin/sh\nbody\n', ['# one'])).toBe('#!/bin/sh\n# one\nbody\n');
  });

  it('is a no-op without fragments', () => {
    expect(composeScript('#!/bin/sh\nbody\n', [])).toBe('#!/bin/sh\nbody\n');
  });

  it('is what the poller sends for a dataset runner and a state probe', () => {
    const spec = { scripts: { run: {
      as: 'service', timeoutSec: 60, linux: 'scripts/run.sh',
      include: { linux: ['scripts/lib/shared.sh'] }, params: {},
    } } };
    const files = JSON.stringify({ 'scripts/run.sh': '#!/bin/sh\nbody\n', 'scripts/lib/shared.sh': '# fragment\n' });
    const source = scriptSource(spec, 'run', files) as { texts: Record<string, string | null> } | null;
    expect(source?.texts.linux).toBe('#!/bin/sh\n# fragment\nbody\n');
    expect(source?.texts.windows).toBeNull();
  });

  it('requires every included file to be shipped with the package', () => {
    const pkg = manifest();
    const files: Record<string, string> = { 'scripts/run.sh': '#!/bin/sh\nbody\n' };
    expect(validateScriptFiles(pkg, files)).toEqual({ ok: false, error: 'the package does not contain the script file "scripts/lib/shared.sh"' });
    files['scripts/lib/shared.sh'] = '   ';
    expect(validateScriptFiles(pkg, files).ok).toBe(false);
    files['scripts/lib/shared.sh'] = '# fragment\n';
    expect(validateScriptFiles(pkg, files).ok).toBe(true);
  });
});

describe('included fragments in a package', () => {
  const files = { 'scripts/run.sh': '#!/bin/sh\nbody\n', 'scripts/lib/shared.sh': '# fragment\n' };

  it('are part of the script file listing and the review', () => {
    const pkg = manifest();
    expect(scriptFilesOf(pkg).sort()).toEqual(['scripts/lib/shared.sh', 'scripts/run.sh']);
    const review = reviewPackage(pkg, files);
    expect(review.widgets[0].scripts[0].files.map(f => [f.platform, f.file])).toEqual([
      ['linux', 'scripts/lib/shared.sh'],
      ['linux', 'scripts/run.sh'],
      // Unraid inherits the Linux package, so the same file runs there through the platform chain.
      ['unraid', 'scripts/lib/shared.sh'],
      ['unraid', 'scripts/run.sh'],
    ]);
    expect(review.widgets[0].scripts[0].files[0].sha256).toBeDefined();
    expect(review.widgets[0].scripts[0].files[0].text).toBe('# fragment\n');
  });

  it('survive export and import with the manifest entry', () => {
    const pkg = manifest();
    const zip = writeZip({ 'manifest.json': JSON.stringify(manifestToJson(pkg)), ...files });
    const entries = readZip(zip);
    const exported = JSON.parse(entries['manifest.json'].toString('utf8'));
    const again = validateManifest(exported);
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.value.widgets[0].spec?.scripts?.run.include).toEqual({ linux: ['scripts/lib/shared.sh'] });
    const rest = Object.fromEntries(Object.entries(entries).filter(([n]) => n !== 'manifest.json').map(([n, b]) => [n, b.toString('utf8')]));
    const imported = validateFiles(rest);
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.value['scripts/lib/shared.sh']).toBe('# fragment\n');
    expect(validateScriptFiles(again.value, imported.value).ok).toBe(true);
  });
});
