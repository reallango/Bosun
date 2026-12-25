import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { validateFiles, validateManifest, validateScriptFiles } from './package-manifest';
import { composeScript, includePathsFor } from './runtime/script-compose';
import { validateParamValues } from './runtime/script-run';
import { scriptFileFor } from './runtime/legacy-keys';
import { scriptExtensionFor } from './runtime/platform-ids';
import { getAdapter } from '@/lib/os/registry';
import type { ActionSpec, ParamPattern, ScriptSpec } from './runtime/spec';

/**
 * The File Manager on Windows. Nothing here ran on a Windows host: the script outputs below are the contract the
 * PowerShell scripts are written to, and the PowerShell logic itself is checked by
 * `test/widgets/files/windows.tests.ps1` (skipped when pwsh is not installed).
 */
const pkg = path.join(process.cwd(), 'widgets', 'files');
const fixturesDir = path.join(process.cwd(), 'test', 'widgets', 'files', 'windows');
const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
const parsed = validateManifest(manifest);
if (!parsed.ok) throw new Error(parsed.error);
const spec = parsed.value.widgets[0].spec!;
const scripts = spec.scripts ?? {};
const actions = spec.actions;

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8')) as Record<string, unknown>;
}

function packageFile(name: string): string {
  return fs.readFileSync(path.join(pkg, name), 'utf8');
}

/** The POSIX patterns the manifest shipped before Windows support, keyed by the shape they describe. */
const POSIX = {
  path: '^/[\\s\\S]*$',
  optionalPath: '^$|^/[\\s\\S]*$',
  jail: '^/.*$',
  name: '^[^/\\x00]+$',
} as const;

const SAMPLES = {
  path: { windows: 'C:\\Users\\Public\\file.txt', posix: '/var/log/syslog', unc: '\\\\srv\\share\\file.txt' },
  optionalPath: { windows: 'C:\\Users\\Public\\file.txt', posix: '/var/log/syslog', unc: '\\\\srv\\share\\file.txt' },
  jail: { windows: 'C:\\Users', posix: '/home' },
  name: { windows: 'report 2026.txt', posix: 'report 2026.txt', windowsBad: 'a:b.txt', posixBad: 'a/b.txt' },
} as const;

type Shape = keyof typeof POSIX;

function shapeOf(pattern: ParamPattern | undefined): Shape | null {
  if (!pattern || typeof pattern === 'string') return null;
  const posix = pattern.posix;
  for (const [shape, value] of Object.entries(POSIX)) if (posix === value) return shape as Shape;
  return null;
}

/** Every parameter of every script and action, with where it came from. */
function everyParam(): Array<{ where: string; name: string; spec: Record<string, unknown> }> {
  const out: Array<{ where: string; name: string; spec: Record<string, unknown> }> = [];
  for (const [id, script] of Object.entries(scripts)) {
    for (const [name, p] of Object.entries(script.params)) out.push({ where: `script:${id}`, name, spec: p as Record<string, unknown> });
  }
  for (const action of actions) {
    for (const [name, p] of Object.entries(action.params)) out.push({ where: `action:${action.id}`, name, spec: p as Record<string, unknown> });
  }
  return out;
}

function validateOne(spec_: Record<string, unknown>, value: unknown, platform?: string): Record<string, string> {
  return validateParamValues({ p: spec_ as never }, { p: value }, platform);
}

/** Whether the script behind a parameter (`script:<id>` or `action:<id>`) ships a Windows file. */
function windowsCapable(where: string): boolean {
  const [kind, id] = where.split(':');
  if (kind === 'script') return scriptFileFor(scripts[id], 'windows') !== null;
  const action = actions.find(a => a.id === id);
  if (!action) return false;
  const scriptId = action.kind === 'download' || action.kind === 'upload'
    ? action.stream?.script
    : action.kind === 'script'
      ? action.variants?.[0]?.script
      : undefined;
  return !!scriptId && scriptFileFor(scripts[scriptId], 'windows') !== null;
}

describe('per-platform path and name patterns', () => {
  const mapped = everyParam().filter(p => shapeOf(p.spec.pattern as ParamPattern | undefined) !== null);

  it('maps every path, jail and name parameter of the whole package', () => {
    expect(mapped.length).toBeGreaterThan(100);
    for (const p of mapped) {
      const pattern = p.spec.pattern as Record<string, string>;
      expect(Object.keys(pattern).sort(), `${p.where}.${p.name}`).toEqual(['default', 'posix', 'windows']);
      expect(pattern.posix, `${p.where}.${p.name}`).toBe(POSIX[shapeOf(pattern)!]);
    }
  });

  it('resolves each parameter to the pattern of the host platform', () => {
    for (const p of mapped) {
      const shape = shapeOf(p.spec.pattern as ParamPattern | undefined)!;
      const s = SAMPLES[shape];
      const label = `${p.where}.${p.name}`;
      // The Windows host takes a real C:\ path (and a UNC path), and refuses a POSIX one.
      expect(() => validateOne(p.spec, s.windows, 'windows'), `${label} windows`).not.toThrow();
      if ('unc' in s) expect(() => validateOne(p.spec, s.unc, 'windows'), `${label} unc`).not.toThrow();
      if (shape !== 'name') expect(() => validateOne(p.spec, s.posix, 'windows'), `${label} windows/posix`).toThrow();
      // Linux keeps exactly the old pattern.
      expect(() => validateOne(p.spec, s.posix, 'linux'), `${label} linux`).not.toThrow();
      if (shape !== 'name') expect(() => validateOne(p.spec, s.windows, 'linux'), `${label} linux/windows`).toThrow();
      // A Windows file name excludes \ / : * ? " < > | ; the POSIX one still allows a colon.
      if (shape === 'name') {
        const names = s as typeof SAMPLES.name;
        expect(() => validateOne(p.spec, names.windowsBad, 'windows'), `${label} windows/bad`).toThrow();
        expect(() => validateOne(p.spec, names.posixBad, 'windows'), `${label} windows/slash`).toThrow();
        expect(() => validateOne(p.spec, names.windowsBad, 'linux'), `${label} linux/colon`).not.toThrow();
        expect(() => validateOne(p.spec, names.posixBad, 'linux'), `${label} linux/slash`).toThrow();
      }
    }
  });

  it('accepts the unchanged POSIX default on Windows, which the script reads as the drive root', () => {
    // Every existing widget instance stores jail "/" and a path default of "/": refusing it on Windows would break the
    // widget before a single script ran. The Windows scripts treat "/" as C:\ and still jail-check every path.
    for (const p of mapped) {
      const shape = shapeOf(p.spec.pattern as ParamPattern | undefined)!;
      if (shape === 'name') continue;
      const label = `${p.where}.${p.name}`;
      expect(() => validateOne(p.spec, '/', 'windows'), label).not.toThrow();
      expect(() => validateOne(p.spec, '/', 'linux'), label).not.toThrow();
    }
    expect(() => validateOne(scripts.list.params.jail as never, '/home', 'windows')).toThrow();
  });

  it('keeps a parameter default valid with no platform known (a schedule, a stored setting)', () => {
    for (const p of mapped) {
      const dflt = p.spec.default;
      if (dflt === undefined) continue;
      expect(() => validateOne(p.spec, dflt, undefined), `${p.where}.${p.name}`).not.toThrow();
      // A script with no Windows file is refused before its parameters matter, so only a script that runs there must
      // accept its own default on Windows (the boot scripts keep "/boot").
      if (windowsCapable(p.where)) expect(() => validateOne(p.spec, dflt, 'windows'), `${p.where}.${p.name} windows`).not.toThrow();
    }
  });

  it('validates a Windows-style request for every script that runs on Windows', () => {
    // The refusal of a write action on Windows must come from the missing script file, never from a parameter that only
    // knew POSIX paths: a Windows host that is told C:\... passes validation and is then refused by platform.
    let checked = 0;
    for (const [id, script] of Object.entries(scripts)) {
      if (!scriptFileFor(script, 'windows')) continue;
      checked++;
      const values: Record<string, string> = {};
      for (const [name, p] of Object.entries(script.params)) {
        const shape = shapeOf((p as { pattern?: ParamPattern }).pattern);
        if (shape === 'path' || shape === 'optionalPath') values[name] = 'C:\\Users\\Public\\file.txt';
        else if (shape === 'jail') values[name] = 'C:\\Users';
        else if (shape === 'name') values[name] = 'report 2026.txt';
        else if (p.type === 'number') values[name] = String(p.min ?? 0);
        else if (p.type === 'boolean') values[name] = 'false';
        else if (p.type === 'text') values[name] = 'text';
        else if (typeof p.pattern === 'string' && new RegExp(p.pattern).test('1797824683')) values[name] = '1797824683';
        else if (typeof p.pattern === 'string' && p.pattern.includes('0-9a-fA-F')) values[name] = 'a'.repeat(64);
        else if (typeof p.pattern === 'string' && new RegExp(p.pattern).test('')) values[name] = '';
        else if (p.default !== undefined) values[name] = String(p.default);
        else values[name] = 'value';
      }
      expect(() => validateParamValues(script.params, values, 'windows'), id).not.toThrow();
    }
    expect(checked).toBe(50);
  });

  it('declares the new write parameters on the action and the script, with no path pattern', () => {
    // These describe the content, not a path, so they are platform-neutral: the same spec on every host, and the
    // action and its script must agree or the UI would send a value the script never reads.
    const NEW: Record<string, string[]> = {
      write: ['encoding', 'newlines', 'force_readonly'],
      write_service: ['encoding', 'newlines', 'force_readonly'],
      upload: ['force_readonly'], upload_service: ['force_readonly'],
      copy: ['force_readonly'], copy_service: ['force_readonly'],
      move: ['force_readonly'], move_service: ['force_readonly'],
      delete: ['force_readonly'], delete_service: ['force_readonly'],
    };
    for (const [id, names] of Object.entries(NEW)) {
      const script = scripts[id] as ScriptSpec;
      const action = actions.find(a => a.id === id);
      expect(action, id).toBeTruthy();
      for (const name of names) {
        expect(script.params[name], `script ${id}.${name}`).toBeTruthy();
        expect(action!.params[name], `action ${id}.${name}`).toBeTruthy();
        expect(script.params[name]).toEqual(action!.params[name]);
        expect((script.params[name] as { pattern?: unknown }).pattern, `${id}.${name}`).toBeUndefined();
      }
    }
    expect(scripts.write.params.encoding).toMatchObject({ values: ['', 'utf8', 'utf8-bom', 'utf16le', 'utf16be'], default: '' });
    expect(scripts.write.params.newlines).toMatchObject({ values: ['keep', 'crlf', 'lf', 'mixed'], default: 'keep' });
    expect(scripts.write.params.force_readonly).toMatchObject({ type: 'boolean', default: false });
    // The editor hands the read result's encoding and newline style back to write, so a save never changes them.
    const editor = spec.screens!.edit.blocks.find(b => (b as { type?: string }).type === 'editor') as { submits?: { action: string; params: Record<string, string> }[] };
    const save = editor.submits?.find(x => x.action === 'write');
    expect(save?.params.encoding).toBe('datasets.file.encoding');
    expect(save?.params.newlines).toBe('datasets.file.newlines');
  });
});

describe('the Windows surface', () => {
  /** The datasets whose script ships a Windows file. */
  function datasetsOn(platform: string): string[] {
    return Object.entries(spec.datasets ?? {})
      .filter(([, ds]) => scriptFileFor(scripts[ds.script], platform) !== null)
      .map(([id]) => id)
      .sort();
  }

  /** The actions that need a host script, and whether that script ships a Windows file. */
  function scriptActions(platform: string): { available: string[]; refused: string[] } {
    const available: string[] = [];
    const refused: string[] = [];
    for (const action of actions) {
      const id = action.kind === 'download' || action.kind === 'upload'
        ? action.stream?.script
        : action.kind === 'script'
          ? (action as ActionSpec).variants?.[0]?.script
          : undefined;
      if (!id) continue;
      const script = scripts[id];
      expect(script, `${action.id} -> ${id}`).toBeTruthy();
      (scriptFileFor(script, platform) ? available : refused).push(action.id);
    }
    return { available: available.sort(), refused: refused.sort() };
  }

  it('offers the read-only, transfer, archive and ACL datasets on Windows', () => {
    expect(datasetsOn('windows')).toEqual([
      'acl', 'acl_service', 'archive_list', 'capabilities', 'du', 'hash', 'hash_service', 'list', 'read', 'roots', 'search', 'tree', 'tree_service',
    ]);
    // Linux and FreeBSD keep the whole POSIX set, including the Unraid flash drive, and have no ACL dataset.
    expect(datasetsOn('linux')).toEqual([
      'archive_list', 'capabilities', 'du', 'hash', 'hash_service', 'info_boot', 'list', 'list_boot', 'read', 'read_boot',
      'roots', 'search', 'tree', 'tree_service',
    ]);
    expect(datasetsOn('freebsd')).toEqual(datasetsOn('linux'));
    expect(datasetsOn('linux')).not.toContain('acl');
  });

  it('offers the read, write and archive actions on Windows and refuses ownership and the boot views', () => {
    const windows = scriptActions('windows');
    expect(windows.available).toEqual([
      'acl_add', 'acl_add_service', 'acl_inheritance', 'acl_inheritance_service', 'acl_owner', 'acl_owner_service',
      'acl_remove', 'acl_remove_service', 'archive_create', 'archive_create_service', 'archive_extract', 'archive_extract_service',
      'copy', 'copy_service', 'delete', 'delete_service', 'delete_verified', 'delete_verified_service', 'download',
      'download_archive', 'du', 'mkdir', 'mkdir_service', 'move', 'move_service', 'preview_stream', 'rename', 'rename_service',
      'search', 'set_mtime', 'set_mtime_service', 'touch', 'touch_service', 'upload', 'upload_service', 'write', 'write_service',
    ]);
    // chmod/chown/chgrp, the verified delete and the Unraid boot views stay POSIX-only.
    expect(windows.refused).toEqual([
      'chgrp', 'chgrp_service', 'chmod', 'chmod_service', 'chown', 'chown_service', 'download_boot',
    ]);
    const linux = scriptActions('linux');
    expect(linux.refused).toEqual([
      'acl_add', 'acl_add_service', 'acl_inheritance', 'acl_inheritance_service', 'acl_owner', 'acl_owner_service',
      'acl_remove', 'acl_remove_service',
    ]);
  });

  it('runs the ownership post step on POSIX and never on Windows', () => {
    // The post step is an action property. Core only hands it `touched` paths that start with "/", so a Windows
    // write's C:\ paths never reach it; the Windows file answers "skipped" if a later change ever does run it.
    const withPost = actions.filter(a => a.post);
    expect(withPost.length).toBeGreaterThan(0);
    for (const action of withPost) expect(action.post!.script).toBe('apply_ownership');
    expect(scriptFileFor(scripts.apply_ownership, 'windows')).toBe('scripts/apply_ownership.ps1');
    expect(packageFile('scripts/apply_ownership.ps1')).toContain('skipped = $true');
  });

  it('refuses a script with no Windows file with the runtime message, and accepts every .ps1 file', () => {
    expect(scriptExtensionFor('windows')).toBe('.ps1');
    expect(getAdapter('windows').manifest.name).toBe('Windows');
    // execute.ts: `if (!file) throw new RuntimeError("This script is not available on ${adapter.manifest.name} hosts")`.
    expect(`This script is not available on ${getAdapter('windows').manifest.name} hosts`).toBe('This script is not available on Windows hosts');
    for (const id of ['chmod', 'chown', 'chgrp', 'download_boot', 'list_boot', 'info_boot', 'read_boot']) {
      expect(scriptFileFor(scripts[id], 'windows'), id).toBeNull();
    }
    for (const id of ['write', 'write_service', 'mkdir', 'mkdir_service', 'touch', 'touch_service', 'rename', 'rename_service', 'copy', 'copy_service', 'move', 'move_service', 'delete', 'delete_service', 'upload', 'upload_service', 'apply_ownership', 'archive_create', 'archive_create_service', 'archive_extract', 'archive_extract_service', 'archive_list', 'download_archive', 'acl', 'acl_service', 'acl_add', 'acl_add_service', 'acl_remove', 'acl_remove_service', 'acl_inheritance', 'acl_inheritance_service', 'acl_owner', 'acl_owner_service']) {
      expect(scriptFileFor(scripts[id], 'windows'), id).not.toBeNull();
    }
    for (const [id, script] of Object.entries(scripts)) {
      const file = scriptFileFor(script as ScriptSpec, 'windows');
      if (file) expect(file.endsWith('.ps1'), id).toBe(true);
    }
  });

  it('leaves the terminal to the platform, which refuses a command terminal on Windows', () => {
    const terminal = actions.find(a => a.id === 'terminal');
    expect(terminal?.kind).toBe('terminal');
    expect(terminal?.commands).toBeUndefined();
    expect(getAdapter('windows').apiTerminalSupported).toBe(false);
  });

  it('composes each Windows script with the common PowerShell fragment', () => {
    const fragment = packageFile('scripts/lib/common.ps1');
    expect(fragment).toContain('function ConvertTo-BosunNormalPath');
    expect(fragment).toContain('function Test-BosunInJail');
    expect(fragment).toContain('function ConvertTo-BosunJsonString');
    for (const id of ['capabilities', 'info', 'roots', 'list', 'read', 'search', 'du', 'download', 'preview_stream', 'write', 'write_service', 'mkdir', 'mkdir_service', 'touch', 'touch_service', 'rename', 'rename_service', 'copy', 'copy_service', 'move', 'move_service', 'delete', 'delete_service', 'upload', 'upload_service', 'apply_ownership', 'tree', 'tree_service', 'hash', 'hash_service', 'delete_verified', 'delete_verified_service', 'set_mtime', 'set_mtime_service', 'acl', 'acl_service', 'acl_add', 'acl_add_service', 'acl_remove', 'acl_remove_service', 'acl_inheritance', 'acl_inheritance_service', 'acl_owner', 'acl_owner_service']) {
      const script = scripts[id] as ScriptSpec;
      const includes = includePathsFor(script, 'windows');
      expect(includes, id).toEqual(['scripts/lib/common.ps1']);
      const text = composeScript(packageFile(script.files!.windows!), includes.map(packageFile));
      // The fragment is inserted after the first comment line, so the script's own header stays first.
      expect(text.startsWith('# '), id).toBe(true);
      expect(text.indexOf('function ConvertTo-BosunNormalPath'), id).toBeLessThan(text.indexOf('$ErrorActionPreference'));
      const code = text.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
      expect(code, id).not.toContain('[Console]::OpenStandardOutput');
      expect(code, id).not.toContain('[Console]::OpenStandardInput');
      expect(code, id).not.toContain('ConvertTo-Json');
      expect(code, id).not.toContain('-AsArray');
      expect(code, id).not.toContain('-Parallel');
    }
  });

  it('ships every Windows script file in the package', () => {
    const files: Record<string, string> = {};
    const walk = (folder: string) => {
      for (const name of fs.readdirSync(folder)) {
        const p = path.join(folder, name);
        if (fs.statSync(p).isDirectory()) walk(p);
        else files[path.relative(pkg, p).split(path.sep).join('/')] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(pkg);
    const checked = validateFiles(files);
    expect(checked.ok, checked.ok ? '' : checked.error).toBe(true);
    if (!checked.ok) return;
    expect(validateScriptFiles(parsed.value, checked.value).ok).toBe(true);
  });
});

describe('the Windows output contract fixtures', () => {
  const KINDS = ['file', 'dir', 'link', 'other'];
  const LINK_KINDS = ['symlink', 'junction', 'mount', 'reparse'];
  const DRIVES = ['fixed', 'removable', 'network', 'cdrom', 'ram', 'unknown'];
  const BASE_KEYS = ['name', 'name_b64', 'kind', 'size', 'modified', 'mode', 'owner', 'group'];
  const OPTIONAL_KEYS = ['hidden', 'system', 'readonly', 'link', 'target', 'outside', 'broken', 'invalid', 'path'];

  function checkItem(item: Record<string, unknown>, where: string): void {
    for (const key of BASE_KEYS) expect(item, `${where} has ${key}`).toHaveProperty(key);
    expect(typeof item.name, where).toBe('string');
    expect(typeof item.name_b64, where).toBe('string');
    expect(Buffer.from(String(item.name_b64), 'base64').length, `${where} name_b64`).toBeGreaterThan(0);
    expect(KINDS, where).toContain(item.kind);
    expect(typeof item.size, where).toBe('number');
    expect(typeof item.modified, where).toBe('number');
    expect(item.mode, where).toBe('');
    expect(item.owner, where).toBe('');
    expect(item.group, where).toBe('');
    for (const key of Object.keys(item)) expect([...BASE_KEYS, ...OPTIONAL_KEYS], `${where} key ${key}`).toContain(key);
    for (const key of ['hidden', 'system', 'readonly', 'outside', 'broken', 'invalid']) {
      if (key in item) expect(item[key], `${where} ${key}`).toBe(true);
    }
    if ('link' in item) {
      expect(LINK_KINDS, where).toContain(item.link);
      expect(item.kind, where).toBe('link');
      expect(typeof item.target, where).toBe('string');
    }
    if (item.kind === 'link') expect('link' in item, `${where} link kind carries a link type`).toBe(true);
    if ('path' in item) expect(String(item.path).includes('\\'), `${where} path`).toBe(true);
  }

  it('list: a folder, its items, the totals and the drive space', () => {
    const listing = fixture('list.json');
    expect(String(listing.path)).toMatch(/^[A-Za-z]:\\/);
    const items = listing.items as Record<string, unknown>[];
    expect(Array.isArray(items)).toBe(true);
    items.forEach((item, i) => checkItem(item, `list[${i}]`));
    expect(typeof listing.total).toBe('number');
    expect(typeof listing.free).toBe('number');
    expect(typeof listing.fs_total).toBe('number');
    const byName = new Map(items.map(i => [i.name as string, i]));
    expect(byName.get('docs-link')?.link).toBe('junction');
    expect(byName.get('docs-link')?.outside).toBeUndefined();
    expect(byName.get('away')?.outside).toBe(true);
    expect(byName.get('gone')?.broken).toBe(true);
    expect(byName.get('desktop.ini')).toMatchObject({ hidden: true, system: true });
    expect(byName.get('readonly.txt')?.readonly).toBe(true);
    expect(byName.get('bad\ud800name')?.invalid).toBe(true);
  });

  it('list: a cut listing says truncated and still counts every entry', () => {
    const listing = fixture('list-truncated.json');
    expect(listing.truncated).toBe(true);
    expect(listing.total).toBe(6000);
    (listing.items as Record<string, unknown>[]).forEach((item, i) => checkItem(item, `truncated[${i}]`));
  });

  it('roots: ready places with a drive kind and the volume space', () => {
    for (const name of ['roots.json', 'roots-jail.json']) {
      const roots = fixture(name).roots as Record<string, unknown>[];
      expect(roots.length, name).toBeGreaterThan(0);
      for (const root of roots) {
        expect(typeof root.name).toBe('string');
        expect(String(root.path)).toMatch(/^(?:[A-Za-z]:\\|\\\\)/);
        expect(typeof root.label).toBe('string');
        expect(DRIVES, name).toContain(root.drive);
        expect(typeof root.free).toBe('number');
        expect(typeof root.total).toBe('number');
        expect(Object.keys(root).sort()).toEqual(['drive', 'free', 'label', 'name', 'path', 'total']);
      }
    }
  });

  it('read: text, encoding, newline style, hash and the truncation flag', () => {
    for (const name of ['read.json', 'read-utf16.json', 'read-binary.json']) {
      const file = fixture(name);
      expect(String(file.path)).toMatch(/^[A-Za-z]:\\/);
      expect(typeof file.name).toBe('string');
      expect(typeof file.size).toBe('number');
      expect(typeof file.modified).toBe('number');
      expect(file.mode).toBe('');
      expect(String(file.sha256)).toMatch(/^[0-9a-f]{64}$/);
      expect(typeof file.truncated).toBe('boolean');
      expect(typeof file.binary).toBe('boolean');
      expect(['utf8', 'utf8-bom', 'utf16le', 'utf16be', 'other']).toContain(file.encoding);
      expect(['crlf', 'lf', 'mixed']).toContain(file.newlines);
      // The editor reads "newline"; the script keeps "newlines" too until it is the only name in use.
      expect(file.newline, name).toBe(file.newlines);
      expect(typeof file.content).toBe('string');
      if (file.binary === true) expect(file.content).toBe('');
    }
    expect(fixture('read.json').newlines).toBe('crlf');
    expect(fixture('read.json').encoding).toBe('utf8');
    expect(fixture('read-utf16.json').encoding).toBe('utf16le');
    expect(fixture('read-binary.json').truncated).toBe(true);
  });

  it('search and du: items with their full Windows path', () => {
    const search = fixture('search.json');
    expect(search.ok).toBe(true);
    expect(String(search.path)).toMatch(/^[A-Za-z]:\\/);
    expect(typeof search.query).toBe('string');
    expect(search.message).toBe('Search finished');
    (search.items as Record<string, unknown>[]).forEach((item, i) => {
      checkItem(item, `search[${i}]`);
      expect(item.path, `search[${i}] path`).toBeTruthy();
    });
    const nested = fixture('search-nested.json');
    const nestedItems = nested.items as Record<string, unknown>[];
    nestedItems.forEach((item, i) => {
      checkItem(item, `search-nested[${i}]`);
      expect(item.path, `search-nested[${i}] path`).toBeTruthy();
    });
    // A hit three folders down is found: the filters decide what is reported, never what is walked.
    expect(nestedItems.map(i => i.path)).toContain('C:\\Users\\bosun-user\\fm\\docs\\deep\\er\\note.md');
    expect(nestedItems.find(i => i.path === 'C:\\Users\\bosun-user\\fm\\docs\\noted')?.kind).toBe('dir');
    // Everything reported is below the folder that was searched.
    for (const item of nestedItems) expect(String(item.path).startsWith('C:\\Users\\bosun-user\\fm\\')).toBe(true);
    // A link that matches is reported and never walked: nothing is reported through it.
    const link = nestedItems.find(i => i.name === 'note-link');
    expect(link?.kind).toBe('link');
    expect(nestedItems.some(i => String(i.path).includes('\\note-link\\'))).toBe(false);
    const du = fixture('du.json');
    expect(du.ok).toBe(true);
    expect(du.message).toBe('Folder sizes ready');
    for (const item of du.items as Record<string, unknown>[]) {
      expect(typeof item.name).toBe('string');
      expect(String(item.path)).toMatch(/^[A-Za-z]:\\/);
      expect(typeof item.size).toBe('number');
    }
    const sizes = (du.items as { size: number }[]).map(i => i.size);
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a));
  });

  it('capabilities and info: exactly the Windows read-only answer', () => {
    expect(fixture('capabilities.json')).toEqual({
      ok: true, platform: 'windows', pathStyle: 'windows', family: 'powershell', zip: true, unzip: true,
      tar: true, gzip: true, acl: true, linkCreate: false, chmod: false, chown: false, terminal: false,
    });
    expect(fixture('info.json')).toEqual({ ok: true, platform: 'windows', pathStyle: 'windows' });
  });

  it('an error before the body is one JSON line the route can answer with', () => {
    const error = fixture('error.json');
    expect(Object.keys(error)).toEqual(['error']);
    expect(error.error).toBe('link target is outside the allowed folder');
    // stream.ts maps this wording to 403 FORBIDDEN before any file header is sent.
    expect(String(error.error)).toMatch(/outside the allowed folder/);
  });

  it('carries no POSIX-only field', () => {
    const text = ['list.json', 'list-truncated.json', 'search.json', 'du.json', 'read.json', 'roots.json',
      'write.json', 'write-utf16.json', 'mkdir.json', 'touch.json', 'rename.json', 'copy.json', 'move.json',
      'delete.json', 'upload.json']
      .map(name => fs.readFileSync(path.join(fixturesDir, name), 'utf8')).join('\n');
    expect(text).not.toContain('unraid');
    expect(text).not.toContain('boot');
    expect(text).not.toContain('mount":true');
  });
});

describe('the Windows write contract fixtures', () => {
  const keys = (value: Record<string, unknown>) => Object.keys(value).sort();

  it('write: the saved file, its size, time, hash and the encoding it kept', () => {
    for (const name of ['write.json', 'write-utf16.json']) {
      const saved = fixture(name);
      expect(keys(saved)).toEqual(['encoding', 'message', 'modified', 'ok', 'path', 'sha256', 'size', 'touched']);
      expect(saved.ok).toBe(true);
      expect(String(saved.path)).toMatch(/^[A-Za-z]:\\/);
      expect(typeof saved.size).toBe('number');
      expect(typeof saved.modified).toBe('number');
      expect(String(saved.sha256)).toMatch(/^[0-9a-f]{64}$/);
      expect(['utf8', 'utf8-bom', 'utf16le', 'utf16be']).toContain(saved.encoding);
      expect(saved.touched).toEqual([saved.path]);
      expect(typeof saved.message).toBe('string');
    }
    expect(fixture('write-utf16.json').encoding).toBe('utf16le');
    // The optimistic lock is the POSIX one: a changed file is refused, never overwritten.
    expect(fixture('write-stale.json')).toEqual({ error: 'the file changed since you opened it' });
  });

  it('mkdir, touch and rename: one item, its path and a message', () => {
    for (const name of ['mkdir.json', 'touch.json', 'touch-existing.json', 'rename.json']) {
      const done = fixture(name);
      expect(keys(done), name).toEqual(['message', 'ok', 'path', 'touched']);
      expect(done.ok, name).toBe(true);
      expect(String(done.path), name).toMatch(/^[A-Za-z]:\\/);
      expect(done.touched, name).toEqual([done.path]);
      expect(String(done.message).length, name).toBeGreaterThan(0);
    }
  });

  it('copy and move: a count, the paths that changed and the links that were not copied', () => {
    const copy = fixture('copy.json');
    expect(copy.ok).toBe(true);
    expect(copy.count).toBe(2);
    expect((copy.touched as string[]).every(p => /^[A-Za-z]:\\/.test(p))).toBe(true);
    expect(copy.skipped).toEqual([{ path: 'C:\\Users\\bosun-user\\fm\\docs\\note-link', reason: 'link (not copied)' }]);
    expect(String(copy.message)).toContain('1 link not copied');

    const partial = fixture('copy-partial.json');
    expect(partial.ok).toBe(false);
    expect(partial.count).toBe(1);
    const results = partial.results as Record<string, unknown>[];
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toBe('file is in use by another process');

    const move = fixture('move.json');
    expect(move.ok).toBe(true);
    expect(move.count).toBe(1);
    expect(move.touched).toEqual(['C:\\Users\\bosun-user\\fm\\archive\\notes.txt']);
  });

  it('delete: the count, the missing count and a per-item failure', () => {
    expect(fixture('delete.json')).toMatchObject({ ok: true, count: 3, missing: 0 });
    const partial = fixture('delete-partial.json');
    expect(partial.ok).toBe(false);
    expect(partial.count).toBe(2);
    const results = partial.results as Record<string, unknown>[];
    expect(results[0].ok).toBe(false);
    expect(String(results[0].error)).toMatch(/read-only; choose force_readonly to delete it/);
  });

  it('upload: the received size and hash, a skip, a conflict and a short body', () => {
    const upload = fixture('upload.json');
    expect(upload.ok).toBe(true);
    expect(upload.size).toBe(4096);
    expect(String(upload.sha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(upload.touched).toEqual([upload.path]);
    expect(fixture('upload-skipped.json')).toMatchObject({ ok: true, skipped: true });
    // upload.sh's conflict exit code, mapped to HTTP 409 by core.
    expect(fixture('upload-conflict.json')).toEqual({ error: 'exists' });
    const short = fixture('upload-short.json');
    expect(Object.keys(short)).toEqual(['error']);
    expect(String(short.error)).toMatch(/^short upload: got \d+ of \d+ bytes$/);
  });

  it('apply_ownership: a Windows no-op that says so', () => {
    const done = fixture('apply-ownership.json');
    expect(done).toMatchObject({ ok: true, skipped: true });
    expect(String(done.message)).toContain('NTFS');
  });
});

describe('the Windows transfer scripts keep the POSIX contract and the safety rules', () => {
  const tree = packageFile('scripts/tree.ps1');
  const hash = packageFile('scripts/hash.ps1');
  const remove = packageFile('scripts/delete_verified.ps1');
  const common = packageFile('scripts/lib/common.ps1');

  it('tree: the manifest fields the adapter reads, names as rel_b64 and no walk through a reparse point', () => {
    expect(tree).toContain('"root_b64":"');
    expect(tree).toContain('"rel_b64":"');
    expect(tree).toContain('"unreadable":true');
    expect(tree).toContain('"truncated":true');
    expect(tree).toContain('ReparsePoint');
    expect(tree).toContain("'link'");
    // A reparse point is reported and never entered: no recursive listing helper is used at all.
    expect(tree).not.toContain('-Recurse');
    expect(tree).not.toContain('FollowSymlink');
    expect(tree).toContain('EnumerateFileSystemInfos');
    // The cap the POSIX tree uses, and the dataset's own output budget.
    expect(tree).toContain('200000');
    expect(tree).toContain('Get-BosunOutputBudget');
    // Exactly one place adds a row, and a folder's own row comes from its parent's listing: a second emission listed
    // every folder twice, which made the engine's second mkdir fail and broke every Windows folder transfer.
    expect(tree.match(/\[void\]\$rows\.Add\(/g)?.length).toBe(1);
    expect(tree).toContain('$stack.Push($children[$i])');
    expect(tree).toContain('[void]$children.Add(@((Join-BosunPath $dir $name), $rel, ($rows.Count - 1)');
  });

  it('set_mtime: the file time, a link and a folder refused, a read-only file reported and left alone', () => {
    const stamp = packageFile('scripts/set_mtime.ps1');
    expect(stamp).toContain('[IO.File]::SetLastWriteTimeUtc');
    // The ticks are UTC whatever the DateTime's Kind says, so the Kind is pinned before the call.
    expect(stamp).toContain('[DateTimeKind]::Utc');
    expect(stamp).toContain('links are never modified');
    expect(stamp).toContain('the path is a folder, not a file');
    expect(stamp).toContain('the file is read-only');
    expect(stamp).not.toContain('IsReadOnly = $false');
    expect(stamp).toContain('ok = $true; path = $path; modified = $modified');
    expect(stamp).toContain('Get-BosunWriteError');
  });

  it('hash: a streaming SHA-256 with a 1 MB buffer and FileShare.Read', () => {
    expect(hash).toContain('"sha256":"');
    expect(hash).toContain('Get-BosunFileSha256');
    expect(common).toMatch(/function Get-BosunFileSha256[\s\S]*?\[IO\.FileShare\]::Read/);
    expect(common).toMatch(/function Get-BosunFileSha256[\s\S]*?1048576/);
    expect(common).toMatch(/function Get-BosunFileSha256[\s\S]*?TransformBlock/);
    expect(hash).toContain('links are never hashed');
  });

  it('delete_verified: re-hashes, never recurses, never deletes a link and keeps the base guards', () => {
    expect(remove).toContain('ok = $true; deleted = $deleted; skipped = $skipped; failed = $failed');
    expect(remove).toContain('Get-BosunFileSha256');
    expect(remove).toContain('no content hash');
    expect(remove).toContain('changed since the copy');
    expect(remove).toContain('read-only');
    expect(remove).toContain('already gone');
    expect(remove).toContain('not empty');
    expect(remove).toContain('Refuse-BosunDestructive');
    expect(remove).toContain('Test-BosunDeleteRel');
    // A path under a folder the account may not enter answers access denied, not "not found": absence must be proven
    // by the nearest existing ancestor before "already gone" is reported, for the root, files and folders.
    expect(remove).toContain('Get-BosunDeleteProbe');
    expect(remove).toContain('Test-BosunDeleteAbsent');
    expect(remove).toContain('Get-BosunDeleteAbsentAncestor');
    expect(remove).toContain('ERROR_FILE_NOT_FOUND');
    expect(remove).toContain('ERROR_PATH_NOT_FOUND');
    expect(remove).toContain('ERROR_ACCESS_DENIED');
    expect(remove).not.toContain('if (-not (Test-BosunExists $itemPath))');
    // Files go one at a time and folders only through Directory.Delete(path,false): nothing is recursive.
    expect(remove).toContain('[IO.Directory]::Delete((Get-BosunLongPath $item), $false)');
    expect(remove).not.toContain('-Recurse');
    expect(remove).not.toContain('Remove-Item');
    expect(remove).not.toContain('Remove-BosunItem');
    // A link, a folder in the path that is now a link, and an item outside the base are all refused.
    expect(remove).toContain('it is now a symbolic link');
    expect(remove).toContain('a folder in the path is now a symbolic link');
    expect(remove).toContain('it is outside the transfer root');
  });
});

describe('the Windows archive and ACL contract fixtures', () => {
  const keys = (value: Record<string, unknown>) => Object.keys(value).sort();

  it('archive_create: the archive, its size, the items it touched and the links it did not follow', () => {
    const made = fixture('archive-create.json');
    expect(keys(made)).toEqual(['message', 'ok', 'path', 'size', 'touched', 'warning']);
    expect(made.ok).toBe(true);
    expect(String(made.path)).toMatch(/^[A-Za-z]:\\.*\.(?:zip|tar|tar\.gz)$/);
    expect(typeof made.size).toBe('number');
    expect(made.touched).toEqual([made.path]);
    expect(made.warning).toBe('');
    expect(String(made.message)).toMatch(/^Created archive /);

    const skipped = fixture('archive-create-skipped.json');
    expect(skipped.skipped).toEqual([{ path: 'C:\\Users\\bosun-user\\fm\\docs\\note-link', reason: 'link (not archived)' }]);
    expect(String(skipped.message)).toContain('1 link not archived');
  });

  it('archive_extract: the folder, the top-level items and a skipped link with its reason', () => {
    for (const name of ['archive-extract.json', 'archive-extract-skipped.json']) {
      const done = fixture(name);
      expect(done.ok, name).toBe(true);
      expect(String(done.path), name).toMatch(/^[A-Za-z]:\\/);
      expect((done.touched as string[]).every(p => /^[A-Za-z]:\\/.test(p)), name).toBe(true);
      expect(String(done.message), name).toMatch(/^Extracted to /);
    }
    expect(fixture('archive-extract-skipped.json').skipped).toEqual([{ name: 'docs/link', reason: 'link (not extracted)' }]);
    expect(String(fixture('archive-extract-skipped.json').message)).toContain('1 entry skipped');
  });

  it('archive_list: names, kinds and sizes, with the POSIX result shape', () => {
    for (const name of ['archive-list.json', 'archive-list-zip.json']) {
      const listing = fixture(name);
      expect(keys(listing), name).toEqual(['items', 'path']);
      expect(String(listing.path), name).toMatch(/^[A-Za-z]:\\/);
      const items = listing.items as Record<string, unknown>[];
      expect(items.length, name).toBeGreaterThan(0);
      for (const item of items) {
        expect(keys(item), name).toEqual(['kind', 'name', 'size']);
        expect(['file', 'dir']).toContain(item.kind);
        expect(typeof item.size, name).toBe('number');
      }
    }
    expect((fixture('archive-list-zip.json').items as { size: number }[])[0].size).toBe(12);
    expect((fixture('archive-list.json').items as { size: number }[])[0].size).toBe(0);
  });

  it('download_archive: the one-line stream header the route turns into a file', () => {
    const header = fixture('download-archive.json');
    expect(header).toEqual({ name: 'files.zip', type: 'application/zip' });
  });

  it('acl: owner, primary group, inheritance and each rule as a human flag plus its mask', () => {
    const acl = fixture('acl.json');
    expect(keys(acl)).toEqual(['aces', 'etag', 'group', 'inheritance', 'ok', 'owner', 'path', 'protected']);
    expect(acl.ok).toBe(true);
    expect(String(acl.owner)).toContain('\\');
    expect(typeof acl.group).toBe('string');
    expect(acl.inheritance).toBe(true);
    expect(acl.protected).toBe(false);
    const aces = acl.aces as Record<string, unknown>[];
    expect(aces.length).toBe(3);
    for (const ace of aces) {
      expect(keys(ace)).toEqual(['appliesTo', 'applies_to', 'inherited', 'mask', 'principal', 'rights', 'sid', 'type']);
      expect(['allow', 'deny']).toContain(ace.type);
      expect(Array.isArray(ace.rights)).toBe(true);
      expect((ace.rights as string[])[0]).toMatch(/^(FullControl|Modify|ReadAndExecute|Read|Write|Special)$/);
      expect(typeof ace.mask).toBe('number');
      expect(typeof ace.inherited).toBe('boolean');
      expect(Array.isArray(ace.appliesTo)).toBe(true);
    }
    expect(aces.map(ace => ace.type)).toContain('deny');
    expect(aces.map(ace => ace.inherited)).toContain(true);
    // An unreadable ACL is one clear error, like every other dataset failure.
    expect(fixture('acl-error.json')).toEqual({ error: 'cannot read the permissions: Access is denied' });
  });
});

describe('the Windows scripts are self-contained', () => {
  const common = packageFile('scripts/lib/common.ps1');
  // The level-33 stream bootstrap puts these in scope for a stream script; nothing else is provided from outside.
  const BOOTSTRAP = ['Set-BosunBodyStarted'];
  const NAME = /[A-Za-z0-9]+-Bosun[A-Za-z0-9]+/g;

  /** A comment or a string literal cannot call a function, so neither is read as one. */
  function codeOnly(text: string): string {
    return text
      // A PowerShell here-string can hold C# char literals; remove it whole before single quotes are paired.
      .replace(/@'[\s\S]*?'@/g, "''")
      .replace(/@"[\s\S]*?"@/g, '""')
      .split('\n')
      .map(line => {
        let quote = '';
        for (let i = 0; i < line.length; i++) {
          const c = line[i];
          if (quote) {
            if (c === quote) quote = '';
            continue;
          }
          if (c === "'" || c === '"') {
            quote = c;
            continue;
          }
          if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
        }
        return line;
      })
      .join('\n')
      .replace(/'(?:[^']|'')*'/g, "''")
      .replace(/"(?:[^"]|"")*"/g, '""');
  }

  function definedIn(text: string): Set<string> {
    const out = new Set<string>();
    const pattern = new RegExp(`function\\s+(${NAME.source})`, 'g');
    for (const m of Array.from(codeOnly(text).matchAll(pattern))) out.add(m[1]);
    return out;
  }

  function calledIn(text: string): Set<string> {
    return new Set(Array.from(codeOnly(text).matchAll(NAME), m => m[0]));
  }

  const windowsScripts = Object.entries(scripts)
    .map(([id, script]) => [id, scriptFileFor(script as ScriptSpec, 'windows')] as const)
    .filter(([, file]) => file !== null);

  it('defines every Bosun helper a Windows script calls in that script or in common.ps1', () => {
    expect(windowsScripts.length).toBe(50);
    const shared = definedIn(common);
    expect(shared.size).toBeGreaterThan(25);
    const missing: string[] = [];
    for (const [id, file] of windowsScripts) {
      const body = packageFile(file!);
      const own = definedIn(body);
      for (const name of Array.from(calledIn(body))) {
        if (own.has(name) || shared.has(name) || BOOTSTRAP.includes(name)) continue;
        missing.push(`${id}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('would have caught Get-BosunVolumeInfo living only in roots.ps1', () => {
    // The helper list.ps1 needs was defined in another script, so the composed listing failed on a live host.
    const list = packageFile('scripts/list.ps1');
    expect(calledIn(list).has('Get-BosunVolumeInfo')).toBe(true);
    expect(definedIn(list).has('Get-BosunVolumeInfo')).toBe(false);
    expect(definedIn(common).has('Get-BosunVolumeInfo')).toBe(true);
    expect(definedIn(common).has('Get-BosunLeafName')).toBe(true);
    expect(definedIn(packageFile('scripts/roots.ps1')).has('Get-BosunVolumeInfo')).toBe(false);
  });

  it('reports every failure as one JSON line, never a PowerShell exception text', () => {
    for (const [id, file] of windowsScripts) {
      const body = packageFile(file!);
      expect(body, id).not.toContain('$_.Exception.Message');
      expect(body, id).not.toContain('$_.ScriptStackTrace');
      expect(body, id).not.toMatch(/^\s*Write-(Error|Host|Warning)\b/m);
      expect(body, id).toMatch(/^} catch \{$/m);
    }
    // An ordinary script hands the record to the shared last-resort handler.
    for (const id of ['capabilities', 'info', 'roots', 'list', 'read', 'search', 'du', 'tree', 'hash', 'delete_verified', 'set_mtime']) {
      expect(packageFile(scripts[id].files!.windows!), id).toContain('Exit-BosunFailure $_');
    }
    // The NTFS permission edits put the refusal in both `error` and `message`.
    for (const id of ['acl_add', 'acl_remove', 'acl_inheritance', 'acl_owner']) {
      expect(packageFile(scripts[id].files!.windows!), id).toContain('Exit-BosunAclFailure $_');
    }
    // A stream script has to answer on $out before the body starts instead.
    expect(packageFile('scripts/download.ps1')).toContain('Write-BosunStreamError $out (Get-BosunInnerError $_).Message');
    // Both handlers unwrap the PowerShell wrapper, so the message is the real one.
    expect(common).toMatch(/function Exit-BosunFailure[\s\S]*?Get-BosunInnerError/);
    expect(common).toMatch(/function Exit-BosunError[\s\S]*?ConvertTo-BosunJsonString/);
    expect(common).toMatch(/function Exit-BosunAclFailure[\s\S]*?ConvertTo-BosunJsonString/);
  });
});

describe('the PowerShell logic tests', () => {
  const script = path.join(process.cwd(), 'test', 'widgets', 'files', 'windows.tests.ps1');
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });

  it('parses every .ps1 and runs the path, jail and JSON checks when pwsh is installed', () => {
    if (probe.status !== 0) {
      console.warn('pwsh is not installed: skipping the PowerShell parse and logic tests');
      return;
    }
    const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script], { encoding: 'utf8', timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('ALL POWERSHELL TESTS PASSED');
  });
});

describe('PowerShell condition syntax in the Windows scripts', () => {
  it('never puts -and / -or after a bare function call inside if (...)', () => {
    // `if (Test-X $a -and (Test-Y $a))` passes `-and (...)` to Test-X as extra arguments and is true whenever Test-X
    // is. Each call must be parenthesised: `if ((Test-X $a) -and (Test-Y $a))`. This once refused every folder delete.
    const dir = path.join(process.cwd(), 'widgets/files/scripts');
    const files = [
      ...fs.readdirSync(dir).filter(f => f.endsWith('.ps1')).map(f => path.join(dir, f)),
      ...fs.readdirSync(path.join(dir, 'lib')).filter(f => f.endsWith('.ps1')).map(f => path.join(dir, 'lib', f)),
    ];
    const bad: string[] = [];
    for (const file of files) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (/\b(?:if|elseif|while)\s*\(\s*(?:-not\s+)?[A-Z][A-Za-z]*-[A-Za-z]+\s+[^()]*\s-(?:and|or)\b/.test(line)) bad.push(`${path.basename(file)}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(bad).toEqual([]);
  });
});

describe('the NTFS permission editing actions', () => {
  const ids = ['acl_add', 'acl_remove', 'acl_inheritance', 'acl_owner'];

  it('declares each action and its service variant for Windows only, with identical parameters', () => {
    for (const id of ids) {
      const action = actions.find(a => a.id === id);
      const service = actions.find(a => a.id === `${id}_service`);
      const script = scripts[id] as ScriptSpec;
      const serviceScript = scripts[`${id}_service`] as ScriptSpec;
      expect(action, id).toBeTruthy();
      expect(service, `${id}_service`).toBeTruthy();
      expect(action!.permission).toBe('files.admin');
      expect(service!.permission).toBe('files.elevated');
      expect(action!.kind).toBe('script');
      expect(service!.kind).toBe('script');
      expect(action!.as).toBe('shell');
      expect(service!.as).toBe('service');
      expect(script.timeoutSec).toBe(600);
      expect(serviceScript.timeoutSec).toBe(600);
      // The service variant once shipped a different default from the shell one; the two must agree exactly.
      expect(service!.params).toEqual(action!.params);
      expect(script.params).toEqual(action!.params);
      expect(serviceScript.params).toEqual(script.params);
      expect(script.as).toBe('shell');
      expect(serviceScript.as).toBe('service');
      expect(script.files?.windows).toBe(`scripts/${id}.ps1`);
      expect(serviceScript.files?.windows).toBe(`scripts/${id}.ps1`);
      expect(scriptFileFor(script, 'windows')).toBe(`scripts/${id}.ps1`);
      expect(scriptFileFor(serviceScript, 'windows')).toBe(`scripts/${id}.ps1`);
      expect(scriptFileFor(script, 'linux')).toBeNull();
      expect(scriptFileFor(script, 'freebsd')).toBeNull();
      expect(script.include?.windows).toEqual(['scripts/lib/common.ps1']);
      expect(serviceScript.include?.windows).toEqual(['scripts/lib/common.ps1']);
      // Every action takes the path and the jail; expected is optional for an API caller and the UI sends it.
      expect(action!.params.path).toBeTruthy();
      expect(action!.params.jail).toBeTruthy();
      expect(action!.params.expected).toMatchObject({ type: 'string', default: '', maxLength: 64 });
      expect(action!.params.preview).toMatchObject({ type: 'boolean', default: false });
      expect(action!.params.recursive).toMatchObject({ type: 'boolean', default: false });
    }
    expect(actions.find(a => a.id === 'acl_add')!.params).toMatchObject({
      type: { values: ['allow', 'deny'], default: 'allow' },
      rights: { values: ['FullControl', 'Modify', 'ReadAndExecute', 'Read', 'Write'] },
      applies_to: { values: ['', 'ThisFolderOnly', 'ThisFolderSubfoldersFiles', 'ThisFolderSubfolders', 'ThisFolderFiles', 'SubfoldersFilesOnly', 'SubfoldersOnly', 'FilesOnly'], default: '' },
    });
    expect(actions.find(a => a.id === 'acl_inheritance')!.params).toMatchObject({
      enabled: { type: 'boolean', default: true },
      convert: { values: ['copy', 'remove'], default: 'copy' },
    });
    expect(actions.find(a => a.id === 'acl_owner')!.params.owner).toBeTruthy();
  });

  it('records each edit answer with the new etag and the rule list', () => {
    for (const name of ['acl-add.json', 'acl-add-preview.json', 'acl-remove.json', 'acl-inheritance.json', 'acl-owner.json']) {
      const result = fixture(name);
      expect(result.ok, name).toBe(true);
      expect(Object.keys(result), name).toEqual(expect.arrayContaining(['aces', 'etag', 'group', 'inheritance', 'owner', 'path', 'protected']));
      expect(String(result.etag), name).toMatch(/^[0-9a-f]{64}$/);
      for (const ace of result.aces as Record<string, unknown>[]) {
        expect(Object.keys(ace), name).toEqual(expect.arrayContaining(['appliesTo', 'applies_to', 'inherited', 'mask', 'principal', 'rights', 'sid', 'type']));
      }
    }
    expect(fixture('acl-add-preview.json').preview).toBe(true);
    expect(fixture('acl-add.json').preview).toBe(false);
    expect(fixture('acl-inheritance.json').inheritance).toBe(false);
    expect(fixture('acl-owner.json').owner).toBe('BOSUN-VM\\Administrator');
  });

  it('records the inheritance-remove lock-out and its rollback safety net', () => {
    const lockout = fixture('acl-inheritance-lockout.json');
    expect(lockout.ok).toBe(false);
    expect(String(lockout.error)).toContain('would leave no Allow access for SYSTEM');
    const rollback = fixture('acl-inheritance-rollback.json');
    expect(rollback.ok).toBe(false);
    expect(String(rollback.error)).toContain('the change was rolled back');
    expect(String(rollback.error)).toContain('would leave no Allow access for SYSTEM');
  });

  it('names real FileSystemRights masks instead of Special', () => {
    const masks = fixture('acl-masks.json');
    const byMask = new Map((masks.aces as { mask: number; rights: string[] }[]).map(a => [a.mask, a.rights]));
    expect(byMask.get(131209)).toEqual(['Read']);
    expect(byMask.get(131241)).toEqual(['ReadAndExecute']);
    expect(byMask.get(197055)).toEqual(['Modify']);
    expect(byMask.get(1245631)).toEqual(['Modify']);
    expect(byMask.get(2032127)).toEqual(['FullControl']);
    expect(byMask.get(278)).toEqual(['Write']);
    const primary = fixture('acl.json').aces as { rights: string[] }[];
    expect(primary.map(ace => ace.rights[0])).toEqual(['FullControl', 'Modify', 'Write']);
    for (const ace of primary) {
      expect(ace.rights).not.toContain('Special');
    }
  });

  it('adds etag and the canonical applies_to to every rule the acl dataset returns', () => {
    const text = packageFile('scripts/acl.ps1');
    expect(text).toContain('etag = (Get-BosunAclEtag $acl)');
    expect(text).toContain('aces = @(Get-BosunAclRules $acl)');
    const common = packageFile('scripts/lib/common.ps1');
    expect(common).toContain('function Get-BosunAclEtag');
    expect(common).toContain('SHA256');
    expect(common).toContain('applies_to = (Get-BosunAclAppliesName $ace)');
    expect(common).toContain('sid = $sid');
  });
});

describe('the Windows ACL editing scripts keep the safety rules', () => {
  const common = packageFile('scripts/lib/common.ps1');
  const add = packageFile('scripts/acl_add.ps1');
  const remove = packageFile('scripts/acl_remove.ps1');
  const inheritance = packageFile('scripts/acl_inheritance.ps1');
  const owner = packageFile('scripts/acl_owner.ps1');
  const all = [add, remove, inheritance, owner];

  it('uses the shared jail, destructive and link guards', () => {
    for (const text of all) {
      expect(text).toContain('Get-BosunJailPath');
      expect(text).toContain('Resolve-BosunAclPath');
      expect(text).not.toContain('icacls');
    }
    expect(common).toMatch(/function Resolve-BosunAclPath[\s\S]*?Refuse-BosunDestructive \$path \$jail/);
    expect(common).toContain('refusing to change the allowed folder itself');
    expect(common).toContain('refusing to change a volume mount point');
    expect(common).toContain('refusing to change permissions through a link or junction');
    expect(common).toContain('Resolve-BosunFinalPath $normal');
  });

  it('refuses a stale view with the reload message and never applies a partial descriptor', () => {
    for (const text of all) {
      expect(text).toContain('permissions changed since you opened them; reload');
      expect(text).toContain('Get-BosunAclEtag');
      expect(text).toContain('Set-BosunAclObject');
    }
    expect(common).toMatch(/function Set-BosunAclObject[\s\S]*?SetAccessControl/);
    expect(common).toMatch(/apply a whole security descriptor in one call/i);
  });

  it('protects SYSTEM, Administrators and the acting account from a lock-out', () => {
    expect(common).toContain('function Assert-BosunAclLockout');
    expect(common).toContain('it would leave no Allow access for');
    expect(common).toContain("'S-1-5-18'");
    expect(common).toContain("'S-1-5-32-544'");
    expect(common).toContain('the account running the script');
    expect(add).toContain('refusing to add a Deny rule for SYSTEM or Administrators');
    expect(add).toContain('refusing to add a Deny rule for Everyone, Authenticated Users or Users');
    expect(remove).toContain('refusing to remove SYSTEM or Administrators access');
    expect(remove).toContain('that rule is inherited from the parent folder; turn off inheritance first');
  });

  it('normalises the stored SYNCHRONIZE bit and handles file flags', () => {
    expect(common).toContain('function Get-BosunAceMask');
    expect(common).toContain('return [int]$ace.FileSystemRights');
    expect(common).toContain('$mask = Get-BosunAceMask $ace');
    expect(common).toContain('function Get-BosunAclNormalizedMask');
    expect(common).toContain('Get-BosunAclNormalizedMask (Get-BosunAceMask $ace)');
    expect(common).not.toMatch(/\[int\]\$ace\.AccessMask\s+-ne\s+\$mask/);
    expect(common).toMatch(/function Test-BosunAclRuleFields[\s\S]*?if \(\$isFile\)[\s\S]*?InheritanceFlags -ne 0/);
    expect(add).toContain("$itemAppliesTo = 'ThisFolderOnly'");
    expect(add).toContain('New-BosunAclRule $principal.sid $type $mask $itemAppliesTo');
    expect(add).toContain('Test-BosunAclRulePresent $check $principal.sid $type $mask $itemAppliesTo $true $itemIsFile');
    expect(remove).toContain('RemoveAccessRuleSpecific($removeAce)');
    expect(remove).toContain('Test-BosunAclRuleFields $ace $principal.sid $type $mask $appliesTo $itemIsFile');
    expect(add).toContain('Get-BosunAclRuleDiff');
    expect(remove).toContain('Get-BosunAclRuleDiff');
  });

  it('never reads the protected AccessMask property from an access rule', () => {
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.name.endsWith('.ps1') ? [full] : [];
    });
    const files = walk(path.join(pkg, 'scripts'));
    const bad: string[] = [];
    for (const file of files) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        const code = line.replace(/#.*$/, '');
        if (/\.AccessMask\b/.test(code)) bad.push(`${path.basename(file)}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it('computes the lock-out guard from the predicted rule set and rolls back a bad write', () => {
    expect(common).toContain('function New-BosunAclSnapshot');
    expect(common).toContain('function Set-BosunAclObjectGuarded');
    expect(common).toContain('function Restore-BosunAclObject');
    expect(common).toContain('SetSecurityDescriptorSddlForm');
    expect(common).toContain('the change was rolled back');
    expect(common).toContain('the change could not be rolled back');
    expect(inheritance).toContain('New-BosunAclSnapshot $predicted.ToArray()');
    expect(inheritance).toContain('-not [bool]$ace.IsInherited');
    expect(inheritance).toContain('Set-BosunAclObjectGuarded $item $acl $after');
    expect(add).toContain('New-BosunAclSnapshot $predicted.ToArray()');
    expect(remove).toContain('New-BosunAclSnapshot $predicted.ToArray()');
    expect(add).toContain('Set-BosunAclObjectGuarded $item $acl $after');
    expect(remove).toContain('Set-BosunAclObjectGuarded $item $acl $after');
  });

  it('bounds a recursive change at 100000 items and never follows a link', () => {
    expect(common).toMatch(/function Get-BosunAclTargets[\s\S]*?100000/);
    expect(common).toContain("reason = 'link or junction (not followed)'");
    expect(common).toContain('ReparsePoint');
    for (const text of all) expect(text).toContain('Get-BosunAclTargets');
    expect(add).toContain('inheritance flags apply to folders only; a file takes ThisFolderOnly');
    expect(add).toContain("$itemAppliesTo = 'ThisFolderOnly'");
    expect(remove).toContain('a file cannot carry inheritance flags');
    expect(inheritance).toContain('SetAccessRuleProtection');
    expect(inheritance).toContain('convert must be copy or remove');
    expect(owner).toContain('SetOwner');
    expect(owner).toContain('changing the owner needs the service account');
  });
});
