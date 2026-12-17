import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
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
  it('has a valid manifest at widget API level 31', () => {
    expect(m.ok, m.ok ? '' : m.error).toBe(true);
    if (!m.ok) return;
    expect(m.value.id).toBe('files');
    expect(m.value.version).toBe('1.2.1');
    expect(m.value.requires?.api).toBe(31);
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

  it('has a download and an upload stream action and no PowerShell script', () => {
    if (!m.ok) return;
    const spec = m.value.widgets[0].spec!;
    const download = spec.actions.find(a => a.id === 'download');
    const upload = spec.actions.find(a => a.id === 'upload');
    expect(download?.kind).toBe('download');
    expect(upload?.kind).toBe('upload');
    expect(download?.stream?.script).toBe('download');
    expect(upload?.stream?.script).toBe('upload');
    for (const s of Object.values(spec.scripts ?? {})) {
      for (const [platform, file] of Object.entries(s.files ?? {})) expect(['linux', 'freebsd'].includes(platform) && !file.endsWith('.ps1')).toBe(true);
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
