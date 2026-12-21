import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateManifest } from './package-manifest';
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
    expect(FILES_PERMISSIONS).toEqual({ read: 'files.read', write: 'files.write', delete: 'files.delete' });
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

  it('ships every new script for Linux and FreeBSD with the common fragment and the right account', () => {
    const wanted: Array<[string, 'shell' | 'service', number]> = [
      ['tree', 'shell', 600],
      ['tree_service', 'service', 600],
      ['hash', 'shell', 3600],
      ['hash_service', 'service', 3600],
      ['delete_verified', 'shell', 3600],
      ['delete_verified_service', 'service', 3600],
    ];
    for (const [id, as, timeoutSec] of wanted) {
      const script = scripts[id];
      expect(script, id).toBeTruthy();
      expect(script.as, id).toBe(as);
      expect(script.timeoutSec, id).toBe(timeoutSec);
      expect(script.files, id).toEqual({
        linux: `scripts/${id.replace('_service', '')}.sh`,
        freebsd: `scripts/${id.replace('_service', '')}.sh`,
      });
      for (const platform of shFiles) {
        expect(script.files?.[platform], `${id}/${platform}`).toMatch(/\.sh$/);
        expect(script.include?.[platform], `${id}/${platform}`).toEqual(['scripts/lib/common.sh']);
      }
    }
  });

  it('does not pretend the new actions exist on Windows yet', () => {
    for (const id of ['tree', 'tree_service', 'hash', 'hash_service', 'delete_verified', 'delete_verified_service']) {
      expect(scripts[id]?.files?.windows, id).toBeUndefined();
    }
    expect(parsed.value.widgets[0].supports).toEqual(['linux', 'freebsd', 'windows']);
  });

  it('keeps the new entries at the end of their arrays/objects', () => {
    expect(actions.slice(-2).map(a => a.id)).toEqual(['delete_verified', 'delete_verified_service']);
    expect(Object.keys(datasets).slice(-6)).toEqual(['tree', 'tree_service', 'hash', 'hash_service', 'acl', 'acl_service']);
    expect(Object.keys(scripts).slice(-8)).toEqual(['tree', 'tree_service', 'hash', 'hash_service', 'delete_verified', 'delete_verified_service', 'acl', 'acl_service']);
  });
});
