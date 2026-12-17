import { describe, it, expect } from 'vitest';
import { validateManifest, validateFiles, compareVersions, manifestToJson } from './package-manifest';
import { readZip, writeZip, crc32, isSafeEntryName, ZipError } from './zip';
import { systemPackages, reservedPackageNames } from './system-packages';

const good = () => ({
  schema: 1, id: 'hello_pkg', name: 'Hello', version: '0.0.1', description: 'd', author: 'me',
  permissions: [{ id: 'hello_pkg.run', label: 'Run hello', description: 'Runs it', group: 'Hello', defaultLevel: 'admin', risk: 'low', scope: 'server' }],
  widgets: [{ type: 'hello_widget', display_name: 'Hello', description: 'x', default_size: { w: 4, h: 3 }, spec: { version: 1, data: { source: 'snapshot', section: 'services', permission: 'hello_pkg.run' }, view: { type: 'text', text: '{x}' } } }],
});

describe('validateManifest', () => {
  it('accepts a good manifest and normalises the widget columns', () => {
    const r = validateManifest(good());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.widgets[0].columns.display_name).toBe('Hello');
      expect(r.value.widgets[0].columns.default_size).toBe('{"w":4,"h":3}');
      expect(r.value.widgets[0].spec?.data).toEqual({ source: 'snapshot', section: 'services', permission: 'hello_pkg.run' });
      expect(r.value.permissions[0].implies).toEqual([]);
    }
  });

  it('validates the optional requires.api and keeps it through manifestToJson', () => {
    const r = validateManifest({ ...good(), requires: { api: 3 } });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.requires).toEqual({ api: 3 });
      const again = validateManifest(manifestToJson(r.value));
      expect(again.ok).toBe(true);
      if (again.ok) expect(again.value.requires).toEqual({ api: 3 });
    }
    // The shape is checked here; whether this Bosun is new enough is a separate refusal (api-level.ts).
    expect(validateManifest({ ...good(), requires: { api: 99 } }).ok).toBe(true);
    // Without requires the package needs level 1.
    const none = validateManifest(good());
    expect(none.ok).toBe(true);
    if (none.ok) {
      expect(none.value.requires).toBeUndefined();
      expect(manifestToJson(none.value).requires).toBeUndefined();
    }

    const bad = (requires: unknown) => validateManifest({ ...good(), requires });
    for (const requires of [[], '3', 3, null, {}, { api: '3' }, { api: 1.5 }, { api: 0 }, { api: -1 }, { api: Number.NaN }, { api: Number.POSITIVE_INFINITY }]) {
      expect(bad(requires).ok, JSON.stringify(requires)).toBe(false);
    }
  });

  it('rejects bad ids, versions, schema and shapes', () => {
    const bad = (mut: (m: any) => void) => { const m: any = good(); mut(m); return validateManifest(m); };
    expect(bad(m => { m.schema = 2; }).ok).toBe(false);
    expect(bad(m => { m.id = 'Bad-Id'; }).ok).toBe(false);
    expect(bad(m => { m.version = '1.0'; }).ok).toBe(false);
    expect(bad(m => { m.version = '1.0.0-beta'; }).ok).toBe(false);
    expect(bad(m => { m.name = ''; }).ok).toBe(false);
    expect(bad(m => { m.widgets = []; }).ok).toBe(false);
    expect(bad(m => { m.widgets[0].type = 'Not Valid'; }).ok).toBe(false);
    expect(bad(m => { m.widgets.push(m.widgets[0]); }).ok).toBe(false);
    expect(bad(m => { m.widgets[0].spec = [1]; }).ok).toBe(false);
    expect(bad(m => { m.widgets[0].default_size = { w: 0, h: 1 }; }).ok).toBe(false);
    expect(validateManifest(null).ok).toBe(false);
    expect(validateManifest([]).ok).toBe(false);
  });

  it('refuses to take over system packages, widget types and built-in permissions', () => {
    const { types, ids } = reservedPackageNames();
    expect(ids).toContain('ssh_terminal');
    expect(validateManifest({ ...good(), id: 'ssh_terminal' }, { reservedIds: ids, reservedTypes: types }).ok).toBe(false);
    const m: any = good(); m.widgets[0].type = 'ssh_terminal';
    expect(validateManifest(m, { reservedIds: ids, reservedTypes: types }).ok).toBe(false);
    const p: any = good(); p.permissions[0].id = 'updates.check';
    expect(validateManifest(p).ok).toBe(false);
    const q: any = good(); q.permissions[0].id = 'other_pkg.run';
    expect(validateManifest(q).ok).toBe(false);
    const dup: any = good(); dup.permissions.push(dup.permissions[0]);
    expect(validateManifest(dup).ok).toBe(false);
  });

  it('does not let a package imply any built-in permission', () => {
    const m: any = good(); m.permissions[0].implies = ['commands.run'];
    expect(validateManifest(m).ok).toBe(false);
    m.permissions[0].implies = ['power.restart'];
    expect(validateManifest(m).ok).toBe(false);
    for (const builtin of ['servers.refresh', 'dashboards.edit', 'power.wake', 'servers.view']) {
      m.permissions[0].implies = [builtin];
      expect(validateManifest(m).ok).toBe(false);
      // Not even from a viewer-level permission, which every user holds.
      m.permissions[0].defaultLevel = 'viewer';
      expect(validateManifest(m).ok).toBe(false);
      m.permissions[0].defaultLevel = 'admin';
    }
    m.permissions[0].implies = ['nope.nothing'];
    expect(validateManifest(m).ok).toBe(false);
  });

  it('does not let a lower-level permission imply a higher-level one of the same package', () => {
    const m: any = good();
    m.permissions = [
      { id: 'hello_pkg.view', label: 'View', description: 'd', group: 'Hello', defaultLevel: 'viewer', risk: 'low', scope: 'server', implies: ['hello_pkg.run'] },
      { id: 'hello_pkg.run', label: 'Run', description: 'd', group: 'Hello', defaultLevel: 'admin', risk: 'low', scope: 'server' },
    ];
    expect(validateManifest(m).ok).toBe(false);
    m.permissions[1].defaultLevel = 'operator';
    expect(validateManifest(m).ok).toBe(false);
    m.permissions[1].defaultLevel = 'viewer';
    expect(validateManifest(m).ok).toBe(true);
    // The other way round (a stronger permission includes a weaker one) is fine.
    m.permissions[0].implies = [];
    m.permissions[1].defaultLevel = 'admin';
    m.permissions[1].implies = ['hello_pkg.view'];
    expect(validateManifest(m).ok).toBe(true);
    // Equal levels are fine too.
    m.permissions[0].defaultLevel = 'admin';
    m.permissions[0].implies = ['hello_pkg.run'];
    expect(validateManifest(m).ok).toBe(true);
  });

  it('accepts an explicit-only permission and refuses to let a lower level imply it', () => {
    const m: any = good();
    m.requires = { api: 31 };
    m.permissions = [
      { id: 'hello_pkg.run', label: 'Run', description: 'd', group: 'Hello', defaultLevel: 'operator', risk: 'low', scope: 'server', implies: ['hello_pkg.boot'] },
      { id: 'hello_pkg.boot', label: 'Boot', description: 'd', group: 'Hello', defaultLevel: 'explicit', risk: 'high', scope: 'server' },
    ];
    expect(validateManifest(m).ok).toBe(false);
    m.permissions[0].implies = [];
    m.requires = { api: 30 };
    expect(validateManifest(m).ok).toBe(false);
    m.requires = { api: 31 };
    expect(validateManifest(m).ok).toBe(true);
    // The stronger explicit permission may include a weaker one: whoever holds it already has that.
    m.permissions[1].implies = ['hello_pkg.run'];
    expect(validateManifest(m).ok).toBe(true);
  });

  it('round-trips through manifestToJson', () => {
    const r = validateManifest(good());
    if (!r.ok) throw new Error(r.error);
    const again = validateManifest(manifestToJson(r.value));
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.value.widgets[0].columns).toEqual(r.value.widgets[0].columns);
  });
});

describe('compareVersions', () => {
  it('orders numerically, not as text', () => {
    expect(compareVersions('0.0.1', '0.0.2')).toBeLessThan(0);
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('2.0.0', '1.99.99')).toBeGreaterThan(0);
  });
});

describe('validateFiles', () => {
  it('accepts small text files and rejects the rest', () => {
    expect(validateFiles({ 'actions/a.json': '{}', 'README.md': Buffer.from('hi') }).ok).toBe(true);
    for (const name of ['../x', '/abs', 'a//b', '.hidden', 'a/../b', 'a b', 'back\\slash']) {
      expect(validateFiles({ [name]: 'x' }).ok, name).toBe(false);
    }
    expect(validateFiles({ 'bin.dat': Buffer.from([1, 0, 2]) }).ok).toBe(false);
    expect(validateFiles({ 'big.txt': 'a'.repeat(2 * 1024 * 1024 + 1) }).ok).toBe(false);
    expect(validateFiles({ 'script.sh': 'a'.repeat(300 * 1024) }).ok).toBe(true);   // real scripts may be larger than a manifest
    expect(validateFiles({ 'bad.txt': Buffer.from([0xff, 0xfe, 0xfd]) }).ok).toBe(false);
  });
});

describe('zip', () => {
  it('round-trips files, including compressible and empty ones', () => {
    const entries = { 'manifest.json': JSON.stringify(good()), 'a/b.txt': 'x'.repeat(5000), 'empty.txt': '' };
    const out = readZip(writeZip(entries));
    expect(Object.keys(out).sort()).toEqual(Object.keys(entries).sort());
    expect(out['a/b.txt'].toString()).toBe('x'.repeat(5000));
    expect(out['empty.txt'].length).toBe(0);
  });
  it('knows the CRC-32 check value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });
  it('rejects unsafe names, bombs, damaged and non-zip input', () => {
    expect(isSafeEntryName('manifest.json')).toBe(true);
    for (const n of ['../evil', 'a/../../b', '/etc/passwd', 'C:\\x', 'a\\b', '']) expect(isSafeEntryName(n), n).toBe(false);
    expect(() => readZip(writeZip({ '../evil': 'x' }))).toThrow(ZipError);
    expect(() => readZip(writeZip({ big: 'a'.repeat(100000) }), { maxEntries: 5, maxEntryBytes: 1000, maxTotalBytes: 5000 })).toThrow(/larger/);
    expect(() => readZip(writeZip({ a: 'a'.repeat(900), b: 'b'.repeat(900) }), { maxEntries: 5, maxEntryBytes: 1000, maxTotalBytes: 1500 })).toThrow(/too much/);
    expect(() => readZip(writeZip(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`f${i}`, 'x']))), { maxEntries: 5, maxEntryBytes: 1000, maxTotalBytes: 5000 })).toThrow(/more than/);
    expect(() => readZip(Buffer.from('not a zip'))).toThrow(ZipError);
    const z = writeZip({ f: 'hello world hello world' });
    z[40] ^= 0xff; // corrupt the data
    expect(() => readZip(z)).toThrow(ZipError);
  });
});

describe('system packages', () => {
  it('lists the widgets that stay built into Bosun at 0.0.1', () => {
    const all = systemPackages();
    const ids = all.map(p => p.id);
    for (const id of ['ssh_terminal']) expect(ids).toContain(id);
    for (const id of ['ollama_status', 'os_update_check', 'docker_containers', 'cpu_memory', 'custom_command']) expect(ids).not.toContain(id);   // bundled packages now
    expect(all.every(p => p.version === '0.0.1')).toBe(true);
  });
});

import fs from 'fs';
import path from 'path';
import { reviewPackage } from './runtime/review';

describe('packages shipped in the repository', () => {
  const root = path.join(process.cwd(), 'widgets');
  const dirs = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('_')) : [];

  it('has at least the Docker package', () => {
    expect(dirs.map(d => d.name)).toContain('docker');
  });

  for (const d of dirs) {
    it(`${d.name} is a valid package whose id matches its folder`, () => {
      const raw = JSON.parse(fs.readFileSync(path.join(root, d.name, 'manifest.json'), 'utf8'));
      const { types, ids } = reservedPackageNames();
      const r = validateManifest(raw, { reservedTypes: types, reservedIds: ids });
      if (!r.ok) throw new Error(r.error);
      expect(r.value.id).toBe(d.name);
      // Every widget declares what it needs to be seen, and every command is reviewable.
      for (const w of r.value.widgets) expect(w.spec?.data.permission).toBeTruthy();
      const review = reviewPackage(r.value);
      expect(review.widgets).toHaveLength(r.value.widgets.length);
      // A package that runs commands is reviewable: every command shows up in the review.
      const runs = r.value.widgets.some(w => w.spec?.data.source === 'command' || (w.spec?.actions.length ?? 0) > 0);
      if (runs) expect(review.commandCount).toBeGreaterThan(0);
    });
  }

  it('the Docker package offers what the built-in Docker widget does', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'docker', 'manifest.json'), 'utf8'));
    const r = validateManifest(raw);
    if (!r.ok) throw new Error(r.error);
    const spec = r.value.widgets[0].spec!;
    // what the built-in Docker widget did is still there; the manager's own actions come on top (see docker-manager.test.ts)
    const ids = spec.actions.map(a => a.id);
    for (const id of ['logs', 'restart', 'shell', 'start', 'stop']) expect(ids).toContain(id);
    // The shell button opens a terminal that runs the package's own command; API keys must pass its check first.
    const shell = spec.actions.find(a => a.id === 'shell')!;
    expect(shell).toMatchObject({ kind: 'terminal', terminal: { ref: 'name', check: 'shell_check' }, permission: 'docker.shell', command: '' });
    expect(shell.terminal?.command).toContain('docker exec -it {{ref}}');
    expect(spec.metrics?.[0]).toMatchObject({ name: 'docker.running', from: { agg: 'count' } });
    // The list look keeps the built-in list; the tiles and gauges looks come on top (level 11).
    const layout = spec.view as unknown as { blocks: Array<{ type: string; view?: any }> };
    const list = layout.blocks.find(b => b.type === 'view')?.view;
    expect(spec.looks?.default).toBe('list');
    expect(spec.looks?.options.map(o => o.id)).toEqual(['list', 'tiles', 'gauges', 'shell']);
    const shellLook = spec.looks?.options.find(o => o.id === 'shell');
    expect(shellLook).toMatchObject({ min_sizes: [{ w: 8, h: 6 }, { w: 6, h: 10 }], default_size: { w: 12, h: 10 } });
    const shellBlock = layout.blocks.find(b => b.type === 'terminal');
    expect(shellBlock).toMatchObject({ action: 'shell', when: { field: 'config.look', equals: 'shell' }, path: 'data' });
    expect(list.row?.actions).toEqual(['container', 'logs', 'shell', 'edit', 'backup_dialog', 'restart', 'stop', 'start']);
    expect(list.filter?.fields).toEqual(['name', 'image']);
    expect(list.toggles?.[0].key).toBe('stopped');
  });
});

describe('look sizes in a manifest', () => {
  const withLooks = (looks: unknown) => {
    const m: any = good();
    m.widgets[0].spec.looks = looks;
    return validateManifest(m);
  };

  it('accepts a look minimum above the widget default size (a look may need more room)', () => {
    expect(withLooks({ default: 'tiles', options: [{ id: 'tiles', label: 'Tiles', min_size: { w: 2, h: 2 }, default_size: { w: 4, h: 3 } }] }).ok).toBe(true);
    expect(withLooks({ default: 'tiles', options: [{ id: 'tiles', label: 'Tiles', min_size: { w: 5, h: 2 } }] }).ok).toBe(true);
  });

  it('refuses a look minimum above the widget max_size', () => {
    const m: any = good();
    m.widgets[0].max_size = { w: 4, h: 4 };
    m.widgets[0].spec.looks = { default: 'tiles', options: [{ id: 'tiles', label: 'Tiles', min_size: { w: 5, h: 2 } }] };
    const r = validateManifest(m);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/min_size.*max_size/);
  });

  it('refuses a look default_size above the widget max_size', () => {
    const m: any = good();
    m.widgets[0].max_size = { w: 4, h: 3 };
    m.widgets[0].spec.looks = { default: 'tiles', options: [{ id: 'tiles', label: 'Tiles', default_size: { w: 6, h: 3 } }] };
    expect(validateManifest(m).ok).toBe(false);
  });
});
