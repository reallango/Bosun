import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateManifest } from '@/lib/widgets/package-manifest';
import type { Block } from './spec-v2';

const docker = () => JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets', 'docker', 'manifest.json'), 'utf8'));

function addGates(empty?: string) {
  const manifest = docker();
  const manage = manifest.widgets[0].spec.screens.manage;
  const tabs = manage.blocks.find((b: { type: string }) => b.type === 'tabs');
  tabs.tabs[0].blocks.push(empty === undefined ? { type: 'gates' } : { type: 'gates', empty });
  return manifest;
}

describe('the gates layout block', () => {
  it('is accepted in a widget that declares reachability, with its optional empty text', () => {
    const parsed = validateManifest(addGates('No gates on this host.'));
    if (!parsed.ok) throw new Error(parsed.error);
    const manage = parsed.value.widgets[0].spec!.screens!.manage;
    const tabs = manage.blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>;
    expect(tabs.tabs[0].blocks.find(b => b.type === 'gates')).toMatchObject({ type: 'gates', empty: 'No gates on this host.' });
  });

  it('is refused in a widget with no reachability block, with a clear message', () => {
    const manifest = addGates();
    delete manifest.widgets[0].spec.reachability;
    expect(validateManifest(manifest)).toMatchObject({
      ok: false,
      error: expect.stringContaining('needs the widget\'s "reachability" block'),
    });
  });
});
