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

describe('the reachability contract of the Docker package', () => {
  it('names a container target, its state field, its start/stop actions and the gates tab', () => {
    const parsed = validateManifest(docker());
    if (!parsed.ok) throw new Error(parsed.error);
    const reachability = parsed.value.widgets[0].spec!.reachability!;
    expect(reachability).toMatchObject({
      target: 'container', noun: 'container', check: 'reachability_check',
      state: { field: 'container_state', running: ['running'], missing: ['missing'] },
      start: 'start', stop: 'stop', checkParam: 'container', controlParam: 'name',
      settings: { screen: 'manage', tab: 'reachability', screenLabel: 'Docker on {server.name}', tabLabel: 'Reachability' },
    });
    expect(reachability.options.network).toMatchObject({ label: 'Network (optional)', type: 'string' });
  });

  it('refuses a tab that has no gates block', () => {
    const manifest = docker();
    manifest.widgets[0].spec.reachability.settings.tab = 'overview';
    expect(validateManifest(manifest)).toMatchObject({ ok: false, error: expect.stringContaining('contain a "gates" block') });
  });
});
