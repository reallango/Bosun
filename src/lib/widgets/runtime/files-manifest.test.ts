import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { availableFileActions, type FileActionChoice } from './files';

interface ManifestAction { id: string; permission: string }
interface FilesBlockManifest {
  type: string;
  open?: string;
  preview?: string;
  previewStream?: string;
  edit?: string;
  download?: string;
  rename?: string;
  copy?: string;
  move?: string;
  delete?: string;
  upload?: string;
  newFolder?: string;
  newFile?: string;
  extract?: string;
  terminal?: string;
  actions?: string[];
  elevated?: Record<string, string>;
}
interface Manifest {
  widgets: { spec: { view: { blocks: FilesBlockManifest[] }; actions: ManifestAction[] } }[];
}

const manifest = JSON.parse(readFileSync(join(process.cwd(), 'widgets/files/manifest.json'), 'utf8')) as Manifest;

/** The rows the FilesBlock offers, built the same way the component builds its FileActionChoice list. */
function choicesFor(block: FilesBlockManifest, actions: ManifestAction[]): FileActionChoice[] {
  const ids = new Set(actions.map(a => a.id));
  const choice = (key: string, id: string | undefined): FileActionChoice => ({
    key,
    actionId: id && ids.has(id) ? id : undefined,
  });
  const out = [
    choice('open', block.open), choice('preview', block.preview), choice('previewStream', block.previewStream),
    choice('edit', block.edit), choice('download', block.download), choice('rename', block.rename),
    choice('copy', block.copy), choice('move', block.move), choice('delete', block.delete),
    choice('upload', block.upload), choice('newFolder', block.newFolder), choice('newFile', block.newFile),
    choice('extract', block.extract), choice('terminal', block.terminal),
  ];
  if (block.actions?.length) out.push(choice('archive', block.actions.find(id => /archive.*create/i.test(id))));
  for (const id of block.actions ?? []) out.push(choice(id, id));
  return out;
}

function allowedIds(actions: ManifestAction[], permissions: readonly string[]): Set<string> {
  const wanted = new Set(permissions);
  return new Set(actions.filter(a => wanted.has(a.permission)).map(a => a.id));
}

const surface = manifest.widgets[0].spec;
const block = surface.view.blocks.find(b => b.type === 'files')!;
const choices = choicesFor(block, surface.actions);

describe('files widget manifest menu', () => {
  it('references only actions that the package defines', () => {
    const ids = new Set(surface.actions.map(a => a.id));
    const referenced = [
      block.open, block.preview, block.previewStream, block.edit, block.download, block.rename, block.copy,
      block.move, block.delete, block.upload, block.newFolder, block.newFile, block.extract, block.terminal,
      ...(block.actions ?? []), ...Object.values(block.elevated ?? {}),
    ].filter((id): id is string => !!id);
    expect(referenced.filter(id => !ids.has(id))).toEqual([]);
  });

  it('gives an admin the full row menu', () => {
    const keys = availableFileActions(choices, allowedIds(surface.actions, surface.actions.map(a => a.permission)));
    expect(Array.from(keys).sort()).toEqual([
      'acl_add', 'acl_inheritance', 'acl_owner', 'acl_remove',
      'archive', 'archive_create', 'archive_extract', 'chgrp', 'chmod', 'chown', 'copy', 'delete', 'download',
      'edit', 'extract', 'move', 'newFile', 'newFolder', 'open', 'preview', 'previewStream', 'rename', 'terminal', 'upload',
    ]);
  });

  it('gives an operator the write menu but not delete or ownership changes', () => {
    const keys = availableFileActions(choices, allowedIds(surface.actions, ['files.view', 'files.read', 'files.write']));
    expect(keys.has('delete')).toBe(false);
    expect(keys.has('chmod')).toBe(false);
    expect(keys.has('chown')).toBe(false);
    expect(keys.has('chgrp')).toBe(false);
    expect(keys.has('terminal')).toBe(false);
    expect(keys.has('acl_add')).toBe(false);
    expect(keys.has('acl_remove')).toBe(false);
    expect(keys.has('acl_inheritance')).toBe(false);
    expect(keys.has('acl_owner')).toBe(false);
    for (const key of ['open', 'preview', 'previewStream', 'download', 'edit', 'rename', 'copy', 'move', 'upload', 'newFolder', 'newFile', 'archive', 'extract']) {
      expect(keys.has(key)).toBe(true);
    }
  });

  it('gives a read-only user previews and downloads only', () => {
    const keys = availableFileActions(choices, allowedIds(surface.actions, ['files.view', 'files.read']));
    expect(Array.from(keys).sort()).toEqual(['download', 'open', 'preview', 'previewStream']);
  });
});

describe('upload size limit reaches the browser', () => {
  it('every upload action the block uses declares a stream maxBytes that the browser spec keeps', async () => {
    const { validateManifest } = await import('@/lib/widgets/package-manifest');
    const { publicSpec } = await import('./spec');
    const raw = JSON.parse(readFileSync(join(process.cwd(), 'widgets/files/manifest.json'), 'utf8'));
    const checked = validateManifest(raw, { reservedTypes: [], reservedIds: [] });
    if (!checked.ok) throw new Error(checked.error);
    const spec = checked.value.widgets[0].spec;
    if (!spec) throw new Error('no spec');
    const block = (spec.view.blocks ?? []).find((b: { type: string }) => b.type === 'files') as unknown as { upload: string; elevated?: Record<string, string> };
    const ids = [block.upload, ...Object.values(block.elevated ?? {}).filter(id => /upload/.test(id))];
    expect(ids.length).toBeGreaterThan(0);
    const pub = publicSpec(spec);
    for (const id of ids) {
      const action = pub.actions.find(a => a.id === id);
      expect(action?.stream?.maxBytes, id).toBe(2 * 1024 ** 3);
    }
  });
});
