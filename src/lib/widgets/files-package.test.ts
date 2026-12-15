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
  it('has a valid manifest at widget API level 30', () => {
    expect(m.ok, m.ok ? '' : m.error).toBe(true);
    if (!m.ok) return;
    expect(m.value.id).toBe('files');
    expect(m.value.version).toBe('1.1.0');
    expect(m.value.requires?.api).toBe(30);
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

  it('keeps the six permissions at the levels the plan asks for', () => {
    if (!m.ok) return;
    const byId = Object.fromEntries(m.value.permissions.map(p => [p.id, p]));
    expect(byId['files.view'].defaultLevel).toBe('operator');
    expect(byId['files.read'].defaultLevel).toBe('operator');
    expect(byId['files.write'].defaultLevel).toBe('operator');
    expect(byId['files.delete'].defaultLevel).toBe('admin');
    expect(byId['files.admin'].defaultLevel).toBe('admin');
    expect(byId['files.elevated'].defaultLevel).toBe('admin');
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
