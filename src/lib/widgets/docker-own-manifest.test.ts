import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets/docker/manifest.json'), 'utf8')) as {
  permissions: Array<Record<string, unknown>>;
  widgets: Array<{ spec: Record<string, any> }>;
};
const spec = manifest.widgets[0].spec;
const actions = spec.actions as Array<Record<string, any>>;

describe('the Docker package own permission', () => {
  it('declares docker.own as a separate server-scoped, admin-level, high-risk permission', () => {
    const own = manifest.permissions.find((p) => p.id === 'docker.own');
    expect(own).toMatchObject({ group: 'Docker', scope: 'server', defaultLevel: 'admin', risk: 'high' });
    expect(String(own!.label)).toMatch(/own/i);
    expect(String(own!.description)).toMatch(/privileged stays separate|never implies docker\.privileged/i);
  });

  it('offers own mode on the standalone container, network, volume and image-pull actions', () => {
    const own = actions.filter((a) => a.own && !a.own.unavailable).map((a) => a.id).sort();
    expect(own).toEqual([
      'container_update', 'create', 'image_pull', 'network_create', 'network_remove', 'own_cleanup', 'recreate',
      'remove', 'restart', 'start', 'stop', 'volume_create', 'volume_remove',
    ]);
    for (const a of actions.filter((a) => a.own && !a.own.unavailable)) expect(a.own.permission).toBe('docker.own');
  });

  it('never offers own mode on privileged variants, prune or stack actions', () => {
    for (const a of actions) {
      if (a.id.includes('privileged') || a.id.includes('prune')) expect(a.own).toBeUndefined();
      // A stack action explains that docker.own cannot run it; it never turns docker.own into a stack grant.
      if (a.id.startsWith('stack_')) {
        if (a.own) expect(a.own.unavailable).toMatch(/docker\.own/);
      }
    }
  });

  it('gives volume and network removal a target so a narrow grant can name the object', () => {
    expect(actions.find((a) => a.id === 'volume_remove')!.target).toEqual({ kind: 'volume', param: 'name' });
    expect(actions.find((a) => a.id === 'network_remove')!.target).toEqual({ kind: 'network', param: 'name' });
  });

  it('declares the ownership scan and serves the report from core', () => {
    expect(spec.ownership).toEqual({ scan: 'own_scan', remove: 'own_remove', intervalSec: 300 });
    expect(spec.datasets.own_report).toMatchObject({ runtime: 'ownership', permission: 'docker.view' });
  });
});
