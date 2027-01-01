import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { validateManifest, scriptFilesOf } from '@/lib/widgets/package-manifest';
import { reviewPackage } from './review';

const dir = path.join(process.cwd(), 'widgets');
const load = (name: string) => {
  const m = validateManifest(JSON.parse(fs.readFileSync(path.join(dir, name, 'manifest.json'), 'utf8')));
  if (!m.ok) throw new Error(m.error);
  return m.value;
};

describe('the install review of a package with scripts', () => {
  it('counts scripts, so a package made only of scripts still asks for confirmation', () => {
    for (const name of ['ollama', 'updates', 'commands']) {
      const r = reviewPackage(load(name));
      expect(r.commandCount, name).toBeGreaterThan(0);
      expect(r.widgets.flatMap(w => w.scripts).length, name).toBeGreaterThan(0);
    }
  });

  it('lists every script with its account, what uses it and the hosts the package may contact', () => {
    const r = reviewPackage(load('ollama'));
    const scripts = r.widgets.flatMap(w => w.scripts);
    expect(scripts.length).toBe(Object.keys(load('ollama').widgets[0].spec!.scripts!).length);
    expect(scripts.every(s => s.as === 'service' || s.as === 'shell')).toBe(true);
    expect(r.network.length).toBeGreaterThan(0);
    expect(r.runsAsService).toBe(true);
    expect(scripts.some(s => s.usedBy.some(u => /state check/.test(u)))).toBe(true);
    expect(scripts.some(s => s.usedBy.some(u => /action/.test(u)))).toBe(true);
  });

  it('shows the hash and the text of each script file when the files are at hand', () => {
    const m = load('commands');
    const files = Object.fromEntries(scriptFilesOf(m).map(f => [f, `# ${f}\necho hi\n`]));
    const r = reviewPackage(m, files);
    const f = r.widgets[0].scripts[0].files[0];
    expect(f.sha256).toBe(crypto.createHash('sha256').update(files[f.file], 'utf8').digest('hex'));
    expect(f.text).toBe(files[f.file]);
    const without = reviewPackage(m).widgets[0].scripts[0].files[0];
    expect(without.sha256).toBeUndefined();
    expect(without.text).toBeUndefined();
  });

  it('shortens a very long script text but hashes all of it', () => {
    const m = load('commands');
    const long = 'x'.repeat(50_000);
    const files = Object.fromEntries(scriptFilesOf(m).map(f => [f, long]));
    const f = reviewPackage(m, files).widgets[0].scripts[0].files[0];
    expect(f.text!.length).toBe(20_000);
    expect(f.truncated).toBe(true);
    expect(f.sha256).toBe(crypto.createHash('sha256').update(long, 'utf8').digest('hex'));
  });

  it('a version 1 package is reviewed as before', () => {
    const r = reviewPackage(load('commands'));
    expect(r.permissions.length).toBeGreaterThan(0);
  });
});

describe('the install review of a package with a busy guard', () => {
  const guardManifest = {
    schema: 1, id: 'guardtest', name: 'Guard test', version: '1.0.0', description: 'A package with a busy guard.',
    author: 'Bosun', requires: { api: 35 },
    permissions: [
      { id: 'guardtest.view', label: 'See it', description: 'See the widget.', group: 'Guard test', defaultLevel: 'viewer', risk: 'low', scope: 'server' },
      { id: 'guardtest.install', label: 'Install', description: 'Install.', group: 'Guard test', defaultLevel: 'operator', risk: 'high', scope: 'server' },
    ],
    widgets: [{
      type: 'guard_test', name: 'Guard test', display_name: 'Guard test', description: 'A widget with a guard.',
      spec: {
        version: 2,
        data: { source: 'command', script: 'probe', as: 'service', parse: 'json', permission: 'guardtest.view' },
        view: { type: 'text', text: '{output}' },
        scripts: {
          probe: { as: 'service', linux: 'scripts/probe.sh', params: {} },
          busy: { as: 'service', linux: 'scripts/busy.sh', timeoutSec: 5, params: {} },
          install: { as: 'service', linux: 'scripts/install.sh', params: {} },
        },
        actions: [{ id: 'install', label: 'Install', kind: 'script', permission: 'guardtest.install', variants: [{ script: 'install' }], disruptive: true }],
        guard: { script: 'busy' },
      },
    }],
  };

  it('lists the guard script like any other, and says what it is for', () => {
    const m = validateManifest(guardManifest);
    if (!m.ok) throw new Error(m.error);
    const r = reviewPackage(m.value);
    const scripts = r.widgets.flatMap(w => w.scripts);
    const busy = scripts.find(s => s.usedBy.some(u => /busy guard/.test(u)));
    expect(busy).toBeDefined();
    expect(busy!.usedBy.some(u => /read-only/.test(u))).toBe(true);
    expect(scripts.length).toBe(3);
    // Counted like any other command, so the guard shows up in the confirmation the admin reads.
    const withoutGuard = JSON.parse(JSON.stringify(guardManifest)) as { widgets: { spec: Record<string, unknown> }[] };
    delete withoutGuard.widgets[0].spec.guard;
    const plain = validateManifest(withoutGuard);
    if (!plain.ok) throw new Error(plain.error);
    expect(r.commandCount).toBe(reviewPackage(plain.value).commandCount + 1);
  });
});
