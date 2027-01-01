import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { FILES_OVERWRITE_PACKAGE_VERSION } from '@/lib/transfer/files-package';
import { validateFiles, validateManifest, validateScriptFiles } from './package-manifest';

const dir = path.join(process.cwd(), 'widgets', 'files');
const raw = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));

function filesIn(folder: string, base = folder): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(folder)) {
    const p = path.join(folder, name);
    const rel = path.relative(base, p).split(path.sep).join('/');
    if (fs.statSync(p).isDirectory()) Object.assign(out, filesIn(p, base));
    else out[rel] = fs.readFileSync(p, 'utf8');
  }
  return out;
}

describe('the File Manager package', () => {
  const m = validateManifest(raw);
  it('has a valid manifest at widget API level 33', () => {
    expect(m.ok, m.ok ? '' : m.error).toBe(true);
    if (!m.ok) return;
    expect(m.value.id).toBe('files');
    expect(m.value.version).toBe('1.6.6');
    expect(m.value.requires?.api).toBe(33);
  });

  it('declares the rename overwrite flag on the release a transfer needs to replace a file', () => {
    if (!m.ok) return;
    // The transfer preflight refuses an overwrite when this parameter is missing, so the constant and the package
    // version must move together.
    expect(m.value.version).toBe(FILES_OVERWRITE_PACKAGE_VERSION);
    const rename = m.value.widgets[0].spec!.scripts?.rename;
    expect(rename?.params?.overwrite).toEqual({ type: 'boolean', default: false });
  });

  it('warns in the view and the manage page when the Unraid array is stopped', () => {
    if (!m.ok) return;
    const spec = m.value.widgets[0].spec!;
    const wanted = {
      type: 'notice',
      level: 'info',
      text: 'The Unraid array is stopped, so /mnt/user and the array disks are not available.',
      when: {
        all: [
          { field: 'data.unraid', equals: true },
          { field: 'data.unraid_array', equals: 'stopped' },
        ],
      },
    };
    const view = spec.view as { blocks?: unknown[] } | undefined;
    expect(view?.blocks).toContainEqual(wanted);
    expect(spec.screens?.manage?.blocks).toContainEqual(wanted);
  });

  it('ships every script and fragment it names', () => {
    if (!m.ok) return;
    const files = validateFiles(filesIn(dir));
    expect(files.ok, files.ok ? '' : files.error).toBe(true);
    if (!files.ok) return;
    const scripts = validateScriptFiles(m.value, files.value);
    expect(scripts.ok, scripts.ok ? '' : scripts.error).toBe(true);
  });

  it('keeps the seven permissions at the levels the plan asks for', () => {
    if (!m.ok) return;
    const byId = Object.fromEntries(m.value.permissions.map(p => [p.id, p]));
    expect(byId['files.view'].defaultLevel).toBe('operator');
    expect(byId['files.read'].defaultLevel).toBe('operator');
    expect(byId['files.write'].defaultLevel).toBe('operator');
    expect(byId['files.delete'].defaultLevel).toBe('admin');
    expect(byId['files.admin'].defaultLevel).toBe('admin');
    expect(byId['files.elevated'].defaultLevel).toBe('admin');
    expect(byId['files.boot'].defaultLevel).toBe('explicit');
    expect(byId['files.boot'].risk).toBe('high');
    expect(byId['files.boot'].scope).toBe('server');
  });

  it('offers read-only boot variants and a setting that must also be on', () => {
    if (!m.ok) return;
    const spec = m.value.widgets[0].spec!;
    for (const id of ['list_boot', 'info_boot', 'read_boot']) {
      expect(spec.datasets?.[id], id).toBeTruthy();
      expect(spec.datasets?.[id].permission).toBe('files.boot');
      expect(spec.datasets?.[id].cacheSec).toBe(0);
    }
    const download = spec.actions.find(a => a.id === 'download_boot');
    expect(download?.kind).toBe('download');
    expect(download?.permission).toBe('files.boot');
    expect(download?.as).toBe('service');
    expect(download?.stream?.script).toBe('download_boot');
    const preview = spec.actions.find(a => a.id === 'preview_boot');
    expect(preview?.kind).toBe('screen');
    expect(preview?.permission).toBe('files.boot');
    expect(preview?.screen).toBe('preview_boot');
    expect(spec.screens?.preview_boot?.load?.file?.dataset).toBe('read_boot');
    for (const id of ['list_boot', 'info_boot', 'read_boot', 'download_boot']) {
      expect(spec.scripts?.[id]?.as, id).toBe('service');
    }
    const setting = (raw.widgets[0].config_schema as Array<Record<string, unknown>>).find(c => c.key === 'bootAccess');
    expect(setting).toMatchObject({ type: 'boolean', default: false });
  });

  it('does not expose write operations on the flash drive', () => {
    if (!m.ok) return;
    const spec = m.value.widgets[0].spec!;
    for (const id of ['upload_boot', 'write_boot', 'delete_boot', 'rename_boot', 'copy_boot', 'move_boot', 'chmod_boot', 'archive_create_boot', 'search_boot', 'du_boot']) {
      expect(spec.actions.find(a => a.id === id), id).toBeUndefined();
      expect(spec.datasets?.[id], id).toBeUndefined();
    }
  });

  it('has a download and an upload stream action', () => {
    if (!m.ok) return;
    const spec = m.value.widgets[0].spec!;
    const download = spec.actions.find(a => a.id === 'download');
    const upload = spec.actions.find(a => a.id === 'upload');
    expect(download?.kind).toBe('download');
    expect(upload?.kind).toBe('upload');
    expect(download?.stream?.script).toBe('download');
    expect(upload?.stream?.script).toBe('upload');
  });

  it('ships Windows files for the read, write and transfer scripts', () => {
    if (!m.ok) return;
    const spec = m.value.widgets[0].spec!;
    const windows = [
      'capabilities', 'info', 'roots', 'list', 'read', 'search', 'du', 'download', 'preview_stream', 'apply_ownership',
      'write', 'write_service', 'mkdir', 'mkdir_service', 'touch', 'touch_service', 'rename', 'rename_service',
      'copy', 'copy_service', 'move', 'move_service', 'delete', 'delete_service', 'upload', 'upload_service',
      'tree', 'tree_service', 'hash', 'hash_service', 'delete_verified', 'delete_verified_service',
      'set_mtime', 'set_mtime_service',
      'archive_create', 'archive_create_service', 'archive_extract', 'archive_extract_service', 'archive_list',
      'download_archive', 'acl', 'acl_service',
      'acl_add', 'acl_add_service', 'acl_remove', 'acl_remove_service', 'acl_inheritance', 'acl_inheritance_service',
      'acl_owner', 'acl_owner_service',
    ];
    for (const id of windows) {
      expect(spec.scripts?.[id]?.files?.windows, id).toMatch(/^scripts\/[a-z_]+\.ps1$/);
      expect(spec.scripts?.[id]?.include?.windows, id).toEqual(['scripts/lib/common.ps1']);
    }
    expect(spec.scripts?.preview_stream.files?.windows).toBe('scripts/download.ps1');
    // The terminal, chmod/chown and the Unraid flash drive stay POSIX-only: a platform with no file is refused at
    // run time with "not available on Windows hosts".
    for (const [id, script] of Object.entries(spec.scripts ?? {})) {
      if (windows.includes(id)) continue;
      expect(script.files?.windows, id).toBeUndefined();
      expect(script.include?.windows, id).toBeUndefined();
    }
  });

  it('gives every path-changing action a jail parameter', () => {
    if (!m.ok) return;
    const spec = m.value.widgets[0].spec!;
    for (const a of spec.actions) {
      if (a.kind === 'screen') continue;
      const params = a.params ?? {};
      if ('path' in params || 'dir' in params || 'paths' in params || 'to' in params) {
        expect(params, a.id).toHaveProperty('jail');
      }
    }
  });
});

describe('the File Manager ownership setting', () => {
  const m = validateManifest(raw);
  const spec = m.ok ? m.value.widgets[0].spec! : null;
  const schema = raw.widgets[0].config_schema as Array<Record<string, unknown>>;
  const setting = (key: string) => schema.find(c => c.key === key);

  it('adds the five settings with the documented defaults and warnings', () => {
    expect(setting('ownershipMode')).toMatchObject({ type: 'select', options: ['auto', 'off', 'custom'], default: 'auto' });
    for (const key of ['ownerUser', 'ownerGroup', 'fileMode', 'dirMode']) {
      expect(setting(key), key).toMatchObject({ type: 'string', default: '' });
    }
    expect(String(setting('ownershipMode')?.description)).toContain('Unraid preset');
    expect(String(setting('ownerUser')?.description)).toContain('nobody');
    expect(String(setting('ownerGroup')?.description)).toContain('users');
    expect(String(setting('fileMode')?.description)).toContain('0666');
    expect(String(setting('dirMode')?.description)).toContain('0777');
    expect(String(setting('fileMode')?.description)).toContain('world-writable');
    expect(String(setting('dirMode')?.description)).toContain('world-writable');
  });

  it('runs the apply script after every write action and never after delete or a manual chmod/chown/chgrp', () => {
    if (!spec) return;
    const writes = [
      'upload', 'write', 'mkdir', 'touch', 'rename', 'copy', 'move', 'archive_create', 'archive_extract',
      'upload_service', 'write_service', 'mkdir_service', 'touch_service', 'rename_service', 'copy_service', 'move_service',
      'archive_create_service', 'archive_extract_service',
    ];
    for (const id of writes) {
      const action = spec.actions.find(a => a.id === id);
      expect(action?.post, id).toMatchObject({ script: 'apply_ownership', as: 'service' });
      expect(action?.post?.settings).toEqual(['ownershipMode', 'ownerUser', 'ownerGroup', 'fileMode', 'dirMode']);
    }
    for (const id of ['delete', 'delete_service', 'chmod', 'chmod_service', 'chown', 'chown_service', 'chgrp', 'chgrp_service']) {
      expect(spec.actions.find(a => a.id === id)?.post, id).toBeUndefined();
    }
  });

  it('declares the apply script as a service script with the policy parameters', () => {
    if (!spec) return;
    const script = spec.scripts?.apply_ownership;
    expect(script?.as).toBe('service');
    expect(script?.params.ownershipMode).toMatchObject({ type: 'string', values: ['auto', 'off', 'custom'], default: 'auto' });
    expect(script?.params.fileMode).toMatchObject({ type: 'string', pattern: '^(|[0-7]{3,4})$' });
    expect(script?.params.dirMode).toMatchObject({ type: 'string', pattern: '^(|[0-7]{3,4})$' });
    expect(script?.params.touched.type).toBe('text');
    expect(script?.files).toMatchObject({ linux: 'scripts/apply_ownership.sh', freebsd: 'scripts/apply_ownership.sh' });
  });

  it('makes auto the Unraid preset only and custom apply on every host', () => {
    if (!spec) return;
    const when = spec.actions.find(a => a.id === 'write')?.post?.when;
    expect(when).toEqual({
      any: [
        { field: 'config.ownershipMode', equals: 'custom' },
        { all: [
          { field: 'config.ownershipMode', equals: 'auto' },
          { field: 'server.os_type', equals: 'unraid' },
        ] },
      ],
    });
  });
});

describe('the File Manager ownership UI text', () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');

  it('renders each setting description in the generic settings dialog', () => {
    const dialog = read('src/components/dialogs/WidgetSettingsDialog.tsx');
    expect(dialog).toContain('field.description');
    const schema = raw.widgets[0].config_schema as Array<{ key: string; description?: string }>;
    for (const key of ['ownershipMode', 'ownerUser', 'ownerGroup', 'fileMode', 'dirMode']) {
      expect(schema.find(c => c.key === key)?.description, key).toBeTruthy();
    }
    expect(schema.find(c => c.key === 'ownershipMode')?.description).toContain('Linux');
    expect(schema.find(c => c.key === 'ownershipMode')?.description).toContain('FreeBSD');
  });

  it('shows the apply step message after an upload', () => {
    const block = read('src/components/widgets/declarative/FilesBlock.tsx');
    const shared = read('src/components/widgets/declarative/stream-xhr.ts');
    expect(block).toContain("qs.set('widget_id'");
    // The upload itself is shared with the `upload` block (level 36); the server's own message is still what is shown.
    expect(block).toContain('startUpload(');
    expect(block).toContain('setNotice(message)');
    expect(shared).toContain('body.message');
    expect(shared).toContain('widget_id');
  });
});
