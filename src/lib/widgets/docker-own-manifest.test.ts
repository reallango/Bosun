import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { resolveScriptArgs } from './runtime/script-action';
import { buildScriptInvocation } from './runtime/script-run';

const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'widgets/docker/manifest.json'), 'utf8')) as {
  permissions: Array<Record<string, unknown>>;
  widgets: Array<{ spec: Record<string, any>; config_schema?: Array<Record<string, any>> }>;
};
const spec = manifest.widgets[0].spec;
const actions = spec.actions as Array<Record<string, any>>;

describe('script action arguments reach the script environment', () => {
  const scriptText = (script: Record<string, any>) => fs.readFileSync(path.join(process.cwd(), 'widgets/docker', script.linux), 'utf8');

  it('passes own_cleanup its instance and dry_run parameters through the real argument resolver', () => {
    const action = actions.find((a) => a.id === 'own_cleanup')!;
    const variant = action.variants.find((v: Record<string, any>) => v.script === 'own_cleanup')!;
    const script = spec.scripts.own_cleanup;
    const args = resolveScriptArgs(variant, script, { param: { instance: 'inst1', dry_run: false } });
    const inv = buildScriptInvocation('linux', scriptText(script), args);
    expect(inv.command).toContain('BOSUN_PARAM_instance=');
    expect(inv.command).toContain('BOSUN_PARAM_dry_run=');
  });

  it('provides every required BOSUN_PARAM_* a docker action script reads', () => {
    for (const action of actions) {
      const params = action.params ?? {};
      if (!Object.keys(params).length) continue;
      const param: Record<string, string | number | boolean> = {};
      for (const [name, pspec] of Object.entries(params) as Array<[string, Record<string, any>]>) {
        param[name] = pspec.type === 'boolean' ? false : pspec.type === 'number' ? 1 : (pspec.default ?? 'sample');
      }
      for (const variant of action.variants ?? []) {
        const raw = spec.scripts[variant.script];
        if (!raw?.linux) continue;
        const script = { ...raw, params: raw.params ?? {} };
        const text = scriptText(script);
        const args = resolveScriptArgs({ ...variant, args: variant.args ?? {} }, script, { param });
        const required = new Set<string>();
        Array.from(text.matchAll(/\$\{?BOSUN_PARAM_([A-Za-z0-9_]+)(?![A-Za-z0-9_])(?!:-)(?!-)/g)).forEach((m) => required.add(m[1]));
        required.forEach((name) => expect(args[name], `${action.id}/${variant.script} needs ${name}`).toBeDefined());
      }
    }
  });
});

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
      'remove', 'restart', 'stack_deploy', 'stack_remove', 'stack_restart', 'stack_start', 'stack_stop',
      'start', 'stop', 'volume_create', 'volume_remove',
    ]);
    for (const a of actions.filter((a) => a.own && !a.own.unavailable)) expect(a.own.permission).toBe('docker.own');
  });

  it('never offers own mode on privileged variants, prune or the stack actions it does not enable', () => {
    for (const a of actions) {
      if (a.id.includes('privileged') || a.id.includes('prune')) expect(a.own).toBeUndefined();
    }
    const enabled = new Set(['stack_deploy', 'stack_start', 'stack_stop', 'stack_restart', 'stack_remove']);
    for (const a of actions.filter((x) => x.id.startsWith('stack_'))) {
      if (enabled.has(a.id)) expect(a.own).toEqual({ permission: 'docker.own' });
      else expect(a.own).toBeUndefined();
    }
    expect(actions.find((a) => a.id === 'stack_deploy')!.stamp).toBe(true);
  });

  it('gives volume and network removal a target so a narrow grant can name the object', () => {
    expect(actions.find((a) => a.id === 'volume_remove')!.target).toEqual({ kind: 'volume', param: 'name' });
    expect(actions.find((a) => a.id === 'network_remove')!.target).toEqual({ kind: 'network', param: 'name' });
  });

  it('offers the admin re-attach confirm and dismiss actions', () => {
    const restore = actions.find((a) => a.id === 'own_restore')!;
    expect(restore).toMatchObject({ permission: 'docker.manage', kind: 'screen', screen: 'edit' });
    expect(restore.when).toEqual({ field: 'suggestion', exists: true });
    const dismiss = actions.find((a) => a.id === 'own_dismiss')!;
    expect(dismiss).toMatchObject({ permission: 'docker.manage', kind: 'script', dismiss: { rowParam: 'id' } });
    expect(dismiss.params.id).toMatchObject({ type: 'string', pattern: '^[0-9a-f]{32}$' });
    const recreate = actions.find((a) => a.id === 'recreate')!;
    expect(recreate.params.restore_id).toMatchObject({ type: 'string', pattern: '^$|^[0-9a-f]{32}$' });
  });

  it('exposes the opt-in orphan policy and grace period as widget settings', () => {
    const schema = manifest.widgets[0].config_schema!;
    expect(schema.find((f) => f.key === 'orphan_policy')).toMatchObject({ type: 'select', options: ['off', 'report', 'remove'], default: 'off' });
    expect(schema.find((f) => f.key === 'grace_hours')).toMatchObject({ type: 'number', default: 24 });
  });

  it('declares the ownership scan and serves the report from core', () => {
    expect(spec.ownership).toEqual({ scan: 'own_scan', remove: 'own_remove', intervalSec: 300 });
    expect(spec.datasets.own_report).toMatchObject({ runtime: 'ownership', permission: 'docker.view' });
  });

  it('runs the ownership scan and the instance cleanup as the privileged service account', () => {
    expect(spec.scripts.own_scan).toMatchObject({ as: 'service', linux: 'scripts/own_scan.sh' });
    expect(spec.scripts.own_cleanup).toMatchObject({ as: 'service', linux: 'scripts/own_cleanup.sh' });
  });
});
