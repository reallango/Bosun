import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateManifest } from './package-manifest';
import { validateParamValues } from './runtime/script-run';
import { FILES_PERMISSIONS } from '@/lib/transfer/files-package';

const dir = path.join(process.cwd(), 'widgets', 'files');
const parsed = validateManifest(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')));
if (!parsed.ok) throw new Error(parsed.error);
const spec = parsed.value.widgets[0].spec!;
const scripts = spec.scripts ?? {};
const datasets = spec.datasets ?? {};
const actions = spec.actions;

const shFiles = ['linux', 'freebsd'];

describe('the File Manager transfer wiring', () => {
  it('keeps the core permission names in one place', () => {
    expect(FILES_PERMISSIONS).toEqual({ read: 'files.read', write: 'files.write', delete: 'files.delete', admin: 'files.admin' });
  });

  it('declares the read-only tree and hash datasets and their service variants', () => {
    expect(datasets.tree).toMatchObject({ script: 'tree', cacheSec: 0, permission: 'files.read', maxOutputKb: 8192 });
    expect(datasets.hash).toMatchObject({ script: 'hash', cacheSec: 0, permission: 'files.read' });
    expect(datasets.tree_service).toMatchObject({ script: 'tree_service', cacheSec: 0, permission: 'files.elevated', maxOutputKb: 8192 });
    expect(datasets.hash_service).toMatchObject({ script: 'hash_service', cacheSec: 0, permission: 'files.elevated' });
  });

  it('declares the verified delete action and its service variant', () => {
    const normal = actions.find(a => a.id === 'delete_verified');
    const service = actions.find(a => a.id === 'delete_verified_service');
    expect(normal).toMatchObject({ kind: 'script', permission: 'files.delete', as: 'shell' });
    expect(service).toMatchObject({ kind: 'script', permission: 'files.elevated', as: 'service' });
    for (const action of [normal, service]) {
      expect(action?.params).toHaveProperty('base');
      expect(action?.params).toHaveProperty('files');
      expect(action?.params).toHaveProperty('dirs');
      expect(action?.params).toHaveProperty('jail');
      expect(action?.params?.files).toMatchObject({ type: 'text', maxLength: 65536, maxLines: 2000 });
      expect(action?.params?.dirs).toMatchObject({ type: 'text', maxLength: 65536, maxLines: 2000 });
      expect(action?.variants?.[0].script).toBe(action?.id);
    }
  });

  it('ships every new script for Linux, FreeBSD and Windows with the common fragment and the right account', () => {
    const wanted: Array<[string, 'shell' | 'service', number]> = [
      ['tree', 'shell', 600],
      ['tree_service', 'service', 600],
      ['hash', 'shell', 3600],
      ['hash_service', 'service', 3600],
      ['delete_verified', 'shell', 3600],
      ['delete_verified_service', 'service', 3600],
      ['set_mtime', 'shell', 30],
      ['set_mtime_service', 'service', 30],
    ];
    for (const [id, as, timeoutSec] of wanted) {
      const script = scripts[id];
      const base = id.replace('_service', '');
      expect(script, id).toBeTruthy();
      expect(script.as, id).toBe(as);
      expect(script.timeoutSec, id).toBe(timeoutSec);
      expect(script.files, id).toEqual({
        linux: `scripts/${base}.sh`,
        freebsd: `scripts/${base}.sh`,
        windows: `scripts/${base}.ps1`,
      });
      for (const platform of shFiles) {
        expect(script.files?.[platform], `${id}/${platform}`).toMatch(/\.sh$/);
        expect(script.include?.[platform], `${id}/${platform}`).toEqual(['scripts/lib/common.sh']);
      }
      expect(script.files?.windows, `${id}/windows`).toMatch(/\.ps1$/);
      expect(script.include?.windows, `${id}/windows`).toEqual(['scripts/lib/common.ps1']);
      // The Windows script file must really exist, so a Windows host is not refused for a missing file.
      expect(fs.existsSync(path.join(dir, script.files!.windows!)), id).toBe(true);
    }
  });

  it('accepts a Windows path, base and jail for the new scripts and their actions', () => {
    const PATH_PATTERN = {
      posix: '^/[\\s\\S]*$',
      windows: '^(?:[A-Za-z]:[\\\\/]|\\\\\\\\)[\\s\\S]*$|^/$',
      default: '^(?:/|[A-Za-z]:[\\\\/]|\\\\\\\\)[\\s\\S]*$',
    };
    const JAIL_PATTERN = {
      posix: '^/.*$',
      windows: '^[A-Za-z]:[\\\\/].*$|^\\\\\\\\.*$|^/$',
      default: '^(?:/|[A-Za-z]:[\\\\/]|\\\\\\\\)[\\s\\S]*$',
    };
    const patternOf = (param: unknown) => (param as { pattern?: unknown }).pattern;
    for (const id of ['tree', 'tree_service', 'hash', 'hash_service', 'delete_verified', 'delete_verified_service', 'set_mtime', 'set_mtime_service']) {
      const script = scripts[id];
      const pathParam = script.params.path ?? script.params.base;
      expect(patternOf(pathParam), `${id}.path`).toEqual(PATH_PATTERN);
      expect(patternOf(script.params.jail), `${id}.jail`).toEqual(JAIL_PATTERN);
      for (const value of ['C:\\Users\\Public\\a.txt', 'C:/Users/Public/a.txt', '\\\\srv\\share\\a.txt']) {
        expect(validateParamValues({ p: pathParam }, { p: value }, 'windows'), `${id} ${value}`).toEqual({ p: value });
      }
      expect(() => validateParamValues({ p: pathParam }, { p: '/srv/a.txt' }, 'windows'), `${id} posix path`).toThrow();
      expect(validateParamValues({ p: pathParam }, { p: '/srv/a.txt' }, 'linux'), `${id} linux`).toEqual({ p: '/srv/a.txt' });
      expect(validateParamValues({ p: script.params.jail }, { p: 'C:\\Users' }, 'windows')).toEqual({ p: 'C:\\Users' });
      expect(validateParamValues({ p: script.params.jail }, { p: '/' }, 'windows')).toEqual({ p: '/' });
    }
    for (const actionId of ['delete_verified', 'delete_verified_service']) {
      const action = actions.find(a => a.id === actionId)!;
      expect(action.params.base, actionId).toEqual(scripts[actionId].params.base);
      expect(action.params.jail, actionId).toEqual(scripts[actionId].params.jail);
    }
    for (const actionId of ['set_mtime', 'set_mtime_service']) {
      const action = actions.find(a => a.id === actionId)!;
      expect(action.params.path, actionId).toEqual(scripts[actionId].params.path);
      expect(action.params.modified, actionId).toEqual(scripts[actionId].params.modified);
      expect(action.params.jail, actionId).toEqual(scripts[actionId].params.jail);
    }
  });

  it('is available on every platform the widget supports', () => {
    expect(parsed.value.widgets[0].supports).toEqual(['linux', 'freebsd', 'windows']);
    for (const id of ['tree', 'tree_service', 'hash', 'hash_service', 'delete_verified', 'delete_verified_service', 'set_mtime', 'set_mtime_service']) {
      expect(scripts[id]?.files?.windows, id).toBe(`scripts/${id.replace('_service', '')}.ps1`);
    }
  });

  it('declares set_mtime for both accounts with a write permission and a digits-only moment', () => {
    // The engine calls `set_mtime` to preserve a source file's modified time; without the action every Windows and
    // POSIX copy reports mtimeNotPreserved. The id, the params and the permission all have to line up.
    const normal = actions.find(a => a.id === 'set_mtime');
    const service = actions.find(a => a.id === 'set_mtime_service');
    expect(normal).toMatchObject({ kind: 'script', permission: 'files.write', as: 'shell', result: 'none' });
    expect(service).toMatchObject({ kind: 'script', permission: 'files.elevated', as: 'service', result: 'none' });
    for (const action of [normal, service]) {
      expect(action?.params).toHaveProperty('path');
      expect(action?.params).toHaveProperty('jail');
      expect(action?.params?.modified).toEqual({ type: 'string', maxLength: 20, pattern: '^[0-9]{1,19}$' });
      expect(action?.variants?.[0].script).toBe(action?.id);
    }
    for (const value of ['0', '1797824683']) {
      expect(validateParamValues(normal!.params, { modified: value }, 'windows').modified).toBe(value);
      expect(validateParamValues(normal!.params, { modified: value }, 'linux').modified).toBe(value);
    }
    for (const value of ['-1', '1797824683.5', '1e9', '']) {
      expect(() => validateParamValues(normal!.params, { modified: value }, 'linux'), value).toThrow();
    }
  });

  it('keeps the new entries at the end of their arrays/objects', () => {
    expect(actions.slice(-12).map(a => a.id)).toEqual([
      'delete_verified', 'delete_verified_service', 'set_mtime', 'set_mtime_service',
      'acl_add', 'acl_add_service', 'acl_remove', 'acl_remove_service',
      'acl_inheritance', 'acl_inheritance_service', 'acl_owner', 'acl_owner_service',
    ]);
    expect(Object.keys(datasets).slice(-6)).toEqual(['tree', 'tree_service', 'hash', 'hash_service', 'acl', 'acl_service']);
    expect(Object.keys(scripts).slice(-18)).toEqual([
      'tree', 'tree_service', 'hash', 'hash_service', 'delete_verified', 'delete_verified_service', 'acl', 'acl_service',
      'set_mtime', 'set_mtime_service',
      'acl_add', 'acl_add_service', 'acl_remove', 'acl_remove_service',
      'acl_inheritance', 'acl_inheritance_service', 'acl_owner', 'acl_owner_service',
    ]);
  });
});
