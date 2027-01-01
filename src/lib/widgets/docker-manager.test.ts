import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateManifest } from './package-manifest';
import { reviewPackage } from './runtime/review';
import { editorInitial, editorSubmitParams, serializeEditor } from './runtime/layout';
import { validateParamValues } from './runtime/script-run';
import { elevatedHint, elevatedSiblingOf, explainElevated } from './runtime/elevated';
import { evalCond, fillTemplate, getPath } from './runtime/spec';
import type { Block, EditorField } from './runtime/spec-v2';

// The Docker manager is a package like any other: its screens, datasets and actions are checked here against each other and
// against the scripts it ships, so a change to one cannot silently break another.
const dir = path.join(process.cwd(), 'widgets', 'docker');
const raw = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const parsed = validateManifest(raw);
if (!parsed.ok) throw new Error(parsed.error);
const manifest = parsed.value;
const spec = manifest.widgets[0].spec!;
const script = (name: string) => fs.readFileSync(path.join(dir, 'scripts', `${name}.sh`), 'utf8');

const editors = (blocks: Block[]): Extract<Block, { type: 'editor' }>[] => blocks.flatMap(b =>
  b.type === 'editor' ? [b] : b.type === 'tabs' ? b.tabs.flatMap(t => editors(t.blocks)) : b.type === 'section' ? editors(b.blocks) : []);

/** The keys of the settings blob (docs/plans/docker-manager.md). */
const BLOB_KEYS = ['name', 'image', 'cmd', 'entrypoint', 'env', 'port', 'volume', 'tmpfs', 'label', 'network', 'network_alias', 'restart', 'hostname', 'user', 'workdir', 'memory', 'cpus', 'shm_size',
  'dns', 'add_host', 'log_driver', 'log_opt', 'stop_signal', 'stop_timeout', 'tty', 'interactive', 'init', 'read_only', 'health_cmd', 'health_interval', 'health_timeout', 'health_retries',
  'privileged', 'pid', 'ipc', 'cap_add', 'cap_drop', 'group_add', 'device', 'security_opt', 'sysctl', 'gpus',
  'identity_preset', 'identity_uid', 'identity_gid', 'identity_umask', 'identity_groups', 'identity_mode'];
const RISKY_KEYS = ['privileged', 'pid', 'ipc', 'cap_add', 'device', 'security_opt', 'sysctl'];

describe('the Docker manager package', () => {
  it('has screens, datasets and menu entries that exist, and a review that lists what runs', () => {
    expect(Object.keys(spec.screens ?? {}).sort()).toEqual(['backup_target', 'container', 'create', 'edit', 'manage', 'registry_login', 'restore_backup', 'shell', 'stack_edit', 'stack_new']);
    expect(spec.menu?.map(m => m.id)).toEqual(['new_container', 'new_stack', 'manage', 'shell']);
    expect(Object.keys(spec.datasets ?? {}).sort()).toEqual(['backups', 'convert', 'detach_result', 'export_compose', 'export_run', 'git_branches', 'git_files', 'git_services', 'host_detect', 'identity_check', 'identity_examples', 'identity_last', 'image_ports', 'image_updates', 'image_updates_summary', 'images', 'inspect', 'networks', 'own_report', 'reachability_check', 'stack_get', 'stacks', 'system', 'volumes']);
    const review = reviewPackage(manifest);
    expect(review.runsAsService).toBe(true);
    expect(review.widgets[0].commands.some(c => /dataset "inspect"/.test(c.what))).toBe(true);
  });

  it('points a plain action that refuses elevated options at the action that allows them', () => {
    const action = (id: string) => spec.actions.find(a => a.id === id)!;
    const sibling = (id: string) => elevatedSiblingOf(action(id), spec.actions)?.id ?? null;
    for (const [plain, elevated] of [
      ['stack_deploy', 'stack_deploy_privileged'], ['stack_deploy_later', 'stack_deploy_privileged_later'],
      ['create', 'create_privileged'], ['recreate', 'recreate_privileged'], ['stack_update', 'stack_update_privileged'],
    ]) expect(sibling(plain), plain).toBe(elevated);
    expect(sibling('container_update')).toBeNull();
    expect(sibling('stack_deploy_privileged')).toBeNull();
    const label = (id: string) => manifest.permissions.find(p => p.id === id)?.label ?? id;
    expect(explainElevated(
      'needs elevated container options (capability SYS_ADMIN, security option seccomp=unconfined)', action('stack_deploy'), spec.actions, label,
    )).toBe('needs elevated container options (capability SYS_ADMIN, security option seccomp=unconfined): use "Deploy with elevated options" (stack_deploy_privileged), which needs the "Use elevated container options" permission');
    expect(explainElevated('the script failed', action('stack_deploy'), spec.actions, label)).toBe('the script failed');
    expect(elevatedHint(action('stack_deploy'), spec.actions, label)).toBe(' Options that need elevation use the "Deploy with elevated options" action (stack_deploy_privileged), which needs the "Use elevated container options" permission.');
    expect(elevatedHint(action('container_update'), spec.actions, label)).toBe('');
  });

  it('the Manage page counts its tabs and keeps the create forms behind buttons', () => {
    const manage = spec.screens!.manage;
    const tabs = manage.blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>;
    const tab = (id: string) => tabs.tabs.find(t => t.id === id)!;
    expect(tab('containers').count).toBe('data');
    for (const id of ['images', 'volumes', 'networks', 'stacks']) expect(tab(id).count, id).toBe(`datasets.${id}`);
    expect(tab('images').blocks[0]).toMatchObject({ type: 'form', open: 'dialog', label: 'Pull image' });
    expect(tab('volumes').blocks[0]).toMatchObject({ type: 'editor', open: 'dialog', label: 'New volume' });
    expect(tab('networks').blocks[0]).toMatchObject({ type: 'editor', open: 'dialog', label: 'New network' });
    expect(manifest.requires).toEqual({ api: 34 }); // level 31: the "elevated.any" rule (a group that gives host access); level 30: row icon and link; level 28: the catalog field (app picker); level 26: platform ids (files, commands, supports); level 25: blocks that hide below a height class; level 12: credential kinds; level 14: editor tabs, validation and the review panel; level 15: reachability gates; level 16: the Manage gates tab; level 17: measured look min_sizes; level 18: the terminal (shell view) block; level 19: the joined Containers table and included script fragments; level 26: the `supports` list; level 34: own mode, the ownership scan and the ownership dataset runtime
  });

  it('the New container form has one app catalogue field that carries no value and is not sent', () => {
    const all: EditorField[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (o.type === 'editor' && Array.isArray(o.fields)) all.push(...(o.fields as EditorField[]));
        Object.values(o).forEach(walk);
      }
    };
    walk(spec.screens);
    const picks = all.filter(f => f.input === 'catalog');
    expect(picks).toHaveLength(1);
    expect(picks[0]).toMatchObject({ name: 'app_pick', catalog: 'app-sources', transient: true });
    const values = editorInitial(all, { values: {} } as never);
    expect('app_pick' in values).toBe(false);
  });

  it('refuses a catalog field that names an unknown catalogue', () => {
    const bad = JSON.parse(JSON.stringify(raw));
    const fix = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(fix);
      else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (o.input === 'catalog') o.catalog = 'nowhere';
        Object.values(o).forEach(fix);
      }
    };
    fix(bad);
    const r = validateManifest(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/catalog field "app_pick" needs "catalog"/);
  });

  it('offers a Shell screen and Manage tab that reuse the Shell action and its session', () => {
    const shell = spec.actions.find(a => a.id === 'shell')!;
    expect(shell).toMatchObject({ kind: 'terminal', permission: 'docker.shell' });
    expect(shell.terminal).toMatchObject({ ref: 'name', session: 'docker-shell', check: 'shell_check' });
    const screen = spec.screens!.shell;
    expect(screen).toMatchObject({ kind: 'page', load: {} });
    const block = {
      type: 'terminal', action: 'shell', path: 'data', only: { field: 'state', equals: 'running' },
      label: '{name}', detail: '{image} · {status}', empty: 'No running containers',
    };
    expect(screen.blocks).toEqual([block]);
    expect(spec.menu?.find(m => m.id === 'shell')).toMatchObject({ label: 'Shell', icon: 'terminal', screen: 'shell', permission: 'docker.shell' });
    const tabs = spec.screens!.manage.blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>;
    expect(tabs.tabs.map(t => t.id)).toContain('shell');
    expect(tabs.tabs.find(t => t.id === 'shell')?.blocks).toEqual([block]);
  });

  it('has a Backups tab over the backups dataset, with the destination state and the pinned image', () => {
    const manage = spec.screens!.manage;
    const tabs = manage.blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>;
    const tab = tabs.tabs.find(t => t.id === 'backups')!;
    expect(tab.count).toBe('datasets.backups.rows');
    expect(manage.load['backups']).toEqual({ dataset: 'backups', args: {} });
    expect(spec.datasets!.backups).toMatchObject({ script: 'backup_list', permission: 'docker.backup', resources: { container: 'container', stack: 'stack' } });
    const view = tab.blocks.find(b => b.type === 'view') as Extract<Block, { type: 'view' }>;
    expect(view.path).toBe('datasets.backups.rows');
    expect((view.view as { columns?: { title: string }[] }).columns?.map(c => c.title)).toEqual(['Target', 'Destination', 'Kind', 'Time', 'Size', 'Added', 'Included', 'Pinned image', 'Snapshot']);
    expect(view.view.open).toBe('restore_backup');
    const facts = tab.blocks.find(b => b.type === 'kv') as Extract<Block, { type: 'kv' }>;
    expect(facts.items.map(i => i.label)).toEqual(['Destination', 'Repository', 'State', 'Snapshots', 'Repository on disk']);
    // The backup dialog sits on the container and stack tabs, with the inclusion and retention options.
    for (const [id, label] of [['containers', 'Back up a container'], ['stacks', 'Back up a stack']] as const) {
      const blocks = tabs.tabs.find(t => t.id === id)!.blocks;
      const editor = blocks.find(b => b.type === 'editor' && b.open === 'dialog' && b.label === label) as Extract<Block, { type: 'editor' }>;
      expect(editor.param, id).toBe('settings');
      expect(editor.submits[0].action, id).toBe('backup_run');
      expect(editor.fields.some(f => f.name === 'keep_daily'), id).toBe(true);
    }
    expect(spec.actions.find(a => a.id === 'backup_run')).toMatchObject({ kind: 'script', permission: 'docker.backup', job: true });
    expect(spec.actions.find(a => a.id === 'backup_restore')).toMatchObject({ kind: 'script', permission: 'docker.restore', job: true });
  });

  it('keeps the backups listing on its own read-only script and restore/delete on the action script', () => {
    const ds = spec.datasets!.backups!;
    const list = spec.scripts![ds.script];
    expect(ds.script).toBe('backup_list');
    expect(list).toBeDefined();
    expect(Object.keys(list.params).sort()).toEqual(['destination', 'kind']);
    expect(ds.credentials).toMatchObject([{ kind: 'backup_destination', entry: 'destination', default: true }]);
    // The destructive mode has no default, so a request that names no mode is refused instead of restoring.
    const action = spec.actions.find(a => a.id === 'backup_restore')!;
    expect(action.params!.mode).toMatchObject({ values: ['restore', 'forget'] });
    expect(action.params!.mode.default).toBeUndefined();
    expect(spec.scripts!.backup_restore.params.mode).toMatchObject({ values: ['restore', 'forget'] });
    expect(spec.scripts!.backup_restore.params.mode.default).toBeUndefined();
  });

  it('never runs a dataset on a script an action can run (variants and before steps included)', () => {
    const actionScripts = new Set<string>();
    for (const action of spec.actions ?? []) {
      if (action.stream?.script) actionScripts.add(action.stream.script);
      for (const key of ['script', 'screenshot', 'input'] as const) {
        const s = action.display?.[key];
        if (s) actionScripts.add(s);
      }
      if (action.post?.script) actionScripts.add(action.post.script);
      if (action.terminal?.check) actionScripts.add(action.terminal.check);
      for (const variant of action.variants ?? []) {
        actionScripts.add(variant.script);
        if (variant.before?.script) actionScripts.add(variant.before.script);
      }
    }
    expect(actionScripts.size).toBeGreaterThan(0);
    for (const [id, dataset] of Object.entries(spec.datasets ?? {})) {
      expect(actionScripts.has(dataset.script), `dataset ${id} runs the action script ${dataset.script}`).toBe(false);
    }
  });

  it('offers the image update check and the new backup and update schedules', () => {
    expect(spec.schedules?.map(s => s.id)).toEqual([
      'image_updates', 'backup', 'identity_check', 'image_update_container', 'image_update_stack', 'image_update_container_backup', 'image_update_stack_backup',
    ]);
    expect(spec.schedules?.find(s => s.id === 'image_updates')).toMatchObject({
      run: { dataset: 'image_updates' }, target: 'server',
      notify: expect.objectContaining({ when: { field: 'update_available', equals: true } }),
    });
    expect(spec.schedules?.find(s => s.id === 'backup')).toMatchObject({
      run: { action: 'backup_run' }, target: 'byKind',
      notify: expect.objectContaining({ title: expect.stringContaining('Scheduled backup') }),
    });
    for (const id of ['image_update_container', 'image_update_stack', 'image_update_container_backup', 'image_update_stack_backup']) {
      expect(spec.schedules?.find(s => s.id === id)?.notify, id).toBeDefined();
    }
    expect(spec.datasets?.image_updates).toBeDefined();
  });

  it('gives the backup actions a per-kind target and the update actions a backup-first variant', () => {
    expect(spec.actions.find(a => a.id === 'backup_run')?.target).toEqual({ byKind: 'kind', param: 'name' });
    expect(spec.actions.find(a => a.id === 'backup_restore')?.target).toEqual({ byKind: 'kind', param: 'name' });
    expect(spec.actions.find(a => a.id === 'backup_dialog')).toMatchObject({ kind: 'screen', screen: 'backup_target', permission: 'docker.backup' });
    expect(spec.actions.find(a => a.id === 'backup_init')).toMatchObject({ kind: 'script', permission: 'docker.backup', job: true });
    for (const id of ['container_update_backup', 'stack_update_images_backup']) {
      const a = spec.actions.find(x => x.id === id)!;
      expect(a.permission, id).toBe('docker.backup_update');
      expect(a.variants?.[0].before, id).toMatchObject({ script: 'backup_run' });
    }
    const perm = manifest.permissions.find(p => p.id === 'docker.backup_update');
    expect(perm?.implies.sort()).toEqual(['docker.backup', 'docker.manage']);
  });

  it('opens the backup dialog prefilled with the row and keeps one backup entry in each row menu', () => {
    const screen = spec.screens!.backup_target;
    const editor = screen.blocks.find(b => b.type === 'editor') as Extract<Block, { type: 'editor' }>;
    expect(editor.param).toBe('settings');
    expect(editor.submits[0]).toMatchObject({ action: 'backup_run', params: { kind: 'values.kind', name: 'values.name' } });
    expect(editor.fields.find(f => f.name === 'kind')).toMatchObject({ value: 'context.kind', transient: true });
    expect(editor.fields.find(f => f.name === 'name')).toMatchObject({ value: 'context.name', transient: true });
    expect(editor.fields.find(f => f.name === 'stack_files')?.when).toEqual({ field: 'values.kind', equals: 'stack' });
    expect(editor.fields.find(f => f.name === 'keep_daily')).toBeDefined();

    const list = (spec.view as unknown as { blocks: Array<{ type: string; view?: { row?: { actions?: string[] } } }> })
      .blocks.find(b => b.type === 'view')!.view!;
    const backups = (ids: string[] | undefined) => (ids ?? []).filter(id => id === 'backup_run' || id === 'backup_dialog');
    expect(backups(list.row?.actions)).toEqual(['backup_dialog']);
    const manage = spec.screens!.manage;
    const tabs = manage.blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>;
    for (const id of ['containers', 'stacks']) {
      const view = (tabs.tabs.find(t => t.id === id)!.blocks.find(b => b.type === 'view') as Extract<Block, { type: 'view' }>).view;
      expect(backups(view.rowActions), id).toEqual(['backup_dialog']);
    }
  });

  it('the Manage page offers bulk actions on its lists and stat tiles on Overview', () => {
    const manage = spec.screens!.manage;
    const tabs = manage.blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>;
    const tab = (id: string) => tabs.tabs.find(t => t.id === id)!;
    const view = (id: string) => (tab(id).blocks.find(b => b.type === 'view') as Extract<Block, { type: 'view' }>).view;
    expect(view('images').bulk).toEqual(['image_remove']);
    expect(view('containers').bulk).toEqual(['stop', 'start', 'container_update', 'container_update_backup', 'remove']);
    expect(view('volumes').bulk).toEqual(['volume_remove']);
    expect(view('stacks').bulk).toEqual(['stack_remove']);
    expect(view('networks').bulk).toBeUndefined();

    const overview = tab('overview').blocks;
    const stat = overview.find(b => b.type === 'stat') as Extract<Block, { type: 'stat' }>;
    expect(stat.items.map(i => i.label)).toEqual(['Running', 'Stopped', 'Updates available', 'Images', 'Volumes', 'Build cache']);
    expect(stat.items.find(i => i.label === 'Stopped')).toMatchObject({ tab: 'containers', tone: { warning: { field: 'datasets.system.containers.stopped', gt: 0 } } });
    expect(stat.items.find(i => i.label === 'Updates available')).toMatchObject({
      tab: 'containers',
      count: { path: 'datasets.updates', where: { field: 'update_available', equals: true } },
      tone: { warning: { count: { path: 'datasets.updates', where: { field: 'update_available', equals: true } }, gt: 0 } },
    });
    // The slow registry check is loaded once, for the joined table; the overview tile counts that same list.
    expect(manage.load?.updates?.dataset).toBe('image_updates');
    expect(manage.load?.updates_summary).toBeUndefined();
    expect(stat.items.find(i => i.label === 'Images')).toMatchObject({ tab: 'images', sub: '{datasets.system.disk.images}' });
    expect(stat.items.find(i => i.label === 'Build cache')).toMatchObject({ tab: 'images', value: '{datasets.system.disk.cache}' });
    // The Containers tab is one table: the container rows joined with the image_updates dataset.
    const containers = (tab('containers').blocks.find(b => b.type === 'view') as Extract<Block, { type: 'view' }>).view as {
      columns?: { title: string; value: string; sort?: string; hideBelow?: string }[];
      filter?: { fields: string[] };
      summary?: { label: string; where?: { field: string; equals: boolean } }[];
      join?: { path: string; on: Record<string, string>; as: string };
    };
    // The image reference is part of the match: a container name alone is not unique across stacks.
    expect(containers.join).toEqual({ path: 'datasets.updates', on: { name: 'container', image: 'image' }, as: 'update' });
    expect(containers.columns?.map(c => c.title)).toEqual(['Name', 'Image', 'State', 'Status', 'Identity', 'Ports', 'Update', 'Note']);
    expect(containers.columns?.find(c => c.title === 'Name')?.sort).toBe('name');
    expect(containers.columns?.find(c => c.title === 'Update')).toMatchObject({
      value: '{update.update}', format: 'badge', tones: { available: 'warning', 'up to date': 'success' },
    });
    expect(containers.columns?.find(c => c.title === 'Note')?.value).toBe('{update.note}');
    expect(containers.filter?.fields).toEqual(['name', 'image', 'update.note']);
    expect(containers.summary?.find(s => s.label === 'updates available')?.where).toEqual({ field: 'update.update_available', equals: true });
    // The old collapsible "Image updates" section is gone.
    expect(tab('containers').blocks.some(b => b.type === 'section')).toBe(false);
    const facts = overview.find(b => b.type === 'kv') as Extract<Block, { type: 'kv' }>;
    expect(facts.items.map(i => i.label)).toEqual(['Docker version', 'Compose', 'Compose', 'Volume drivers', 'Network drivers', 'Disk used by containers']);
  });

  it('offers the image update actions on a container row that has an update', () => {
    const containers = (spec.screens!.manage.blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>)
      .tabs.find(t => t.id === 'containers')!.blocks.find(b => b.type === 'view') as Extract<Block, { type: 'view' }>;
    const actions = containers.view.rowActions ?? [];
    // The plain update comes first, then the backup-first variant, so both are offered side by side.
    expect(actions.filter(id => id === 'container_update' || id === 'container_update_backup')).toEqual(['container_update', 'container_update_backup']);
    expect((containers.view.bulk ?? []).filter(id => id === 'container_update' || id === 'container_update_backup')).toEqual(['container_update', 'container_update_backup']);
    for (const id of ['container_update', 'container_update_backup']) {
      expect(actions, id).toContain(id);
      const a = spec.actions.find(x => x.id === id)!;
      expect(a.when, id).toEqual({ field: 'update.update_available', equals: true });
      expect(a.params.name.from, id).toBe('update.container');
      expect(a.params.stack.from, id).toBe('update.stack');
      expect(a.params.service.from, id).toBe('update.service');
      expect(a.confirm?.title, id).toContain('{name}');
      // The slow registry check is dropped after a successful update, so the next refresh checks again at once.
      expect(a.invalidates, id).toEqual(['image_updates', 'image_updates_summary']);
    }
    const stacks = (spec.screens!.manage.blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>)
      .tabs.find(t => t.id === 'stacks')!.blocks.find(b => b.type === 'view') as Extract<Block, { type: 'view' }>;
    expect((stacks.view.rowActions ?? []).filter(id => id === 'stack_update_images' || id === 'stack_update_images_backup')).toEqual(['stack_update_images', 'stack_update_images_backup']);
    // The plain variants say that no backup is taken, so they are not mistaken for the backup-first pair.
    expect(spec.actions.find(x => x.id === 'container_update')!.confirm?.title).toContain('without a backup');
    expect(spec.actions.find(x => x.id === 'stack_update_images')!.confirm?.title).toContain('without a backup');
    for (const id of ['stack_update_images', 'stack_update_images_backup', 'stack_update', 'stack_update_privileged']) {
      expect(spec.actions.find(x => x.id === id)!.invalidates, id).toEqual(['image_updates', 'image_updates_summary']);
    }
    // The schedules and MCP tools still call the actions with explicit parameters; only the view's `from` paths changed.
    const schedule = spec.schedules!.find(s => s.id === 'image_update_container')!;
    expect(schedule.run).toEqual({ action: 'container_update', params: { stack: '', service: '', health_timeout: 180 } });
    expect(schedule.target).toBe('container');
  });

  it('joins updates on the configured image reference both scripts read', () => {
    expect(spec.data?.map?.image).toBe('Image');
    expect(spec.data?.map?.image_id).toBe('ImageId');
    // ps.sh keeps the fast `docker ps` value, but replaces a bare id with `.Config.Image`; image_updates.sh reads it directly.
    expect(script('ps')).toContain('{{json .Image}}');
    expect(script('ps')).toContain('{{.Config.Image}}');
    expect(script('image_updates')).toContain('local_image_rows');
    expect(fs.readFileSync(path.join(dir, 'scripts', 'lib', 'image_local.sh'), 'utf8')).toContain('{{.Config.Image}}');
  });

  it('keeps risky things behind their own permissions', () => {
    const perms = (id: string) => spec.actions.find(a => a.id === id)!.permission;
    for (const id of ['create_privileged', 'recreate_privileged', 'stack_deploy_privileged']) expect(perms(id), id).toBe('docker.privileged');
    for (const id of ['create', 'recreate', 'stack_deploy', 'image_pull', 'volume_create', 'network_create']) expect(perms(id), id).toBe('docker.manage');
    for (const id of ['remove', 'image_remove', 'image_prune', 'volume_remove', 'volume_prune', 'network_remove', 'network_prune', 'stack_remove']) expect(perms(id), id).toBe('docker.delete');
    // backups and restores are their own high-risk permissions
    expect(perms('backup_run')).toBe('docker.backup');
    expect(perms('backup_restore')).toBe('docker.restore');
    // the plain actions never pass allow_risky, the privileged ones always do
    const lit = (id: string) => spec.actions.find(a => a.id === id)!.variants?.length;
    expect(lit('create')).toBe(1);
    expect(raw.widgets[0].spec.actions.find((a: { id: string }) => a.id === 'create').variants[0].args.allow_risky).toBe('literal:false');
    expect(raw.widgets[0].spec.actions.find((a: { id: string }) => a.id === 'create_privileged').variants[0].args.allow_risky).toBe('literal:true');
    expect(raw.widgets[0].spec.actions.find((a: { id: string }) => a.id === 'stack_deploy').variants[0].args.allow_risky).toBe('literal:false');
    expect(raw.widgets[0].spec.actions.find((a: { id: string }) => a.id === 'stack_deploy_privileged').variants[0].args.allow_risky).toBe('literal:true');
    // the dataset that shows a container's environment needs the manage permission
    expect(spec.datasets!.inspect.permission).toBe('docker.manage');
    expect(spec.datasets!.reachability_check).toMatchObject({ script: 'reachability_check', permission: 'docker.view', target: { kind: 'container', param: 'container' } });
    expect(spec.datasets!.stack_get.permission).toBe('docker.manage');
  });

  it('asks for confirmation before anything is removed or replaced', () => {
    for (const id of ['remove', 'image_remove', 'image_prune', 'volume_remove', 'volume_prune', 'network_remove', 'network_prune', 'stack_remove', 'recreate', 'recreate_privileged', 'stack_deploy_privileged', 'backup_restore']) {
      expect(spec.actions.find(a => a.id === id)!.confirm, id).toBeTruthy();
    }
    for (const id of ['remove', 'volume_remove', 'stack_remove']) expect(spec.actions.find(a => a.id === id)!.confirm!.requireText, id).toBeTruthy();
    // Removing a stack can also delete its volumes, off by default, like removing a container.
    const stackRemove = spec.actions.find(a => a.id === 'stack_remove')!;
    expect(stackRemove.params?.volumes).toMatchObject({ type: 'boolean', default: false });
    expect(stackRemove.variants?.[0].args).toEqual({ volumes: 'param.volumes' });
  });

  it('the editors use only keys of the settings blob, and mark the risky ones', () => {
    for (const screenId of ['edit', 'create']) {
      const [ed] = editors(spec.screens![screenId].blocks);
      const fields = ed.fields.filter(f => f.input !== 'heading' && f.input !== 'button' && !f.transient);
      for (const f of fields) expect(BLOB_KEYS, `${screenId}.${f.name}`).toContain(f.key ?? f.name);
      for (const k of RISKY_KEYS) expect(fields.find(f => (f.key ?? f.name) === k)?.warn, `${screenId}.${k} warns`).toBeTruthy();
      expect(fields.find(f => f.name === 'cap_drop')?.warn).toBeUndefined();
    }
  });

  it('every key of the blob the editors can send is understood by the create and recreate scripts', () => {
    const [ed] = editors(spec.screens!.create.blocks);
    for (const f of ed.fields.filter((x: EditorField) => x.input !== 'heading' && x.input !== 'button' && !x.transient)) {
      const key = f.key ?? f.name;
      for (const s of ['container_create', 'container_recreate']) expect(script(s), `${s} knows "${key}"`).toMatch(new RegExp(`\\b${key}\\)|['"]${key}['"]|\\b${key}\\b`));
    }
  });

  it('stack_retag accepts exactly the four parameters that Bosun self-update sends', () => {
    // src/lib/update/rollout.ts retag() calls stack_retag with only { name, service, image, as }. A node whose build
    // predates parameter defaults sends exactly those four, so any other declared parameter (required or optional)
    // would make the self-update fail with "Missing parameter: <name>" before the script runs.
    const params = spec.actions.find(a => a.id === 'stack_retag')!.params!;
    expect(Object.keys(params).sort()).toEqual(['as', 'image', 'name', 'service']);
    for (const p of Object.values(params)) expect(p).not.toHaveProperty('default');
  });

  it('what an editor sends is accepted by the script parameters', () => {
    const [ed] = editors(spec.screens!.edit.blocks);
    const ctx = { context: { name: 'web' }, datasets: { networks: [{ name: 'bridge' }], cur: { settings: { name: 'web', image: 'nginx:1', restart: 'always', env: ['A=1'], port: ['8080:80/tcp'], volume: ['/srv/a:/a:ro'], tty: 'true' } } } };
    const values = editorInitial(ed.fields, ctx);
    const blob = serializeEditor(ed.fields, values);
    expect(blob).toContain('image=nginx:1');
    expect(blob).toContain('port=8080:80/tcp');
    expect(blob).toContain('tty=true');
    expect(blob).not.toContain('privileged=true');
    const params = spec.scripts!.container_recreate.params;
    expect(() => validateParamValues(params, { name: 'web', settings: blob, allow_risky: 'false' })).not.toThrow();
    expect(() => validateParamValues(params, { name: 'web', settings: blob + '\nnot a key value line', allow_risky: 'false' })).toThrow();
  });

  it('a stack from the editor or from GitHub is deployed with the parameters its script declares', () => {
    const [ed] = editors(spec.screens!.stack_new.blocks);
    const values = editorInitial(ed.fields, { context: undefined });
    values.name = 'demo'; values.yaml = 'services:\n  web:\n    image: nginx\n';
    const params = spec.scripts!.stack_deploy.params;
    expect(() => validateParamValues(params, { name: 'demo', source: 'editor', yaml: String(values.yaml), env: '', repo: '-', branch: '-', file: '-', pull: 'false', allow_risky: 'false', override: '', start: 'now', credential: 'auto' })).not.toThrow();
    expect(() => validateParamValues(params, { name: 'demo', source: 'git', yaml: '', env: 'A=1', repo: 'https://github.com/owner/repo', branch: 'main', file: 'deploy/compose.yaml', pull: 'true', allow_risky: 'false', override: 'svc.web.port=8080:80/tcp\nsvc.web.container_name=site', start: 'later', credential: 'auto' })).not.toThrow();
    expect(() => validateParamValues(params, { name: 'demo', source: 'git', yaml: '', env: '', repo: 'http://github.com/owner/repo', branch: 'main', file: 'a', pull: 'false', allow_risky: 'false', override: '', credential: 'auto' })).toThrow();   // https only
    expect(() => validateParamValues(params, { name: 'Bad Name', source: 'editor', yaml: '', env: '', repo: '-', branch: '-', file: '-', pull: 'false', allow_risky: 'false', override: '', credential: 'auto' })).toThrow();
    expect(() => validateParamValues(params, { name: 'demo', source: 'git', yaml: '', env: '', repo: 'https://github.com/owner/repo', branch: 'main', file: 'a.yml', pull: 'false', allow_risky: 'false', override: 'svc.web.volume=/etc:/etc\nrm -rf /', credential: 'auto' })).toThrow();   // an override line must be a svc.<service>.<setting>=value line
    // no script reads a package secret any more: the Git token and the backup destination are credential entries
    for (const [id, s] of Object.entries(spec.scripts!)) expect(s.secrets, id).toBeUndefined();
    // Only the scripts that really reach git get the Git credential: a deployment (stack_deploy) and an update from
    // source (stack_action with op update). Every other Docker action runs without it, so an older node never has to
    // supply a repo or credential it does not use.
    const gitScripts = ['stack_deploy', 'git_branches', 'git_files', 'git_services'];
    const actions = (Array.isArray(spec.actions) ? spec.actions : Object.values(spec.actions ?? {})) as { id: string; params?: Record<string, unknown>; variants?: { script: string; args?: Record<string, string>; credentials?: unknown }[] }[];
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) {
      for (const v of a.variants ?? []) {
        const usesGit = gitScripts.includes(v.script) || (v.script === 'stack_action' && v.args?.op === 'literal:update');
        if (!usesGit) continue;
        expect(v.credentials, a.id).toEqual(expect.arrayContaining([{ kind: 'git', entry: 'credential', url: 'repo' }]));
      }
    }
    // The actions that never reach git do not take its parameters or credential either (self-update retags with four
    // parameters only, and an older node would otherwise refuse the call before the script runs).
    for (const id of ['container_update', 'container_update_backup', 'stack_start', 'stack_stop', 'stack_restart', 'stack_guard_up', 'stack_update_images', 'stack_update_images_backup', 'stack_retag']) {
      const action = actions.find(a => a.id === id)!;
      expect(Object.keys(action.params ?? {}), id).not.toContain('repo');
      expect(Object.keys(action.params ?? {}), id).not.toContain('credential');
      for (const v of action.variants ?? []) expect(((v.credentials ?? []) as { kind?: string }[]).some(c => c.kind === 'git'), id).toBe(false);
    }
    expect(spec.datasets!.backups!.credentials).toMatchObject([{ kind: 'backup_destination', entry: 'destination', default: true }]);
  });
});

describe('the credential entry a dialog names', () => {
  // A migrated entry id (the store writes mig_<kind>_<slug>) and the id of an entry created in the UI.
  const MIGRATED = 'mig_backup_destination_backups_migrated';
  const UUID = '0f7c4a2e-1b3d-4a5f-9c8e-2d6b7a1c3e5f';
  const allActions = () => {
    const raw = spec.actions as unknown;
    return (Array.isArray(raw) ? raw : Object.values(raw ?? {})) as {
      id: string; params?: Record<string, { pattern?: string; default?: unknown }>;
      variants?: { script: string; args?: Record<string, string>; before?: { script: string; args?: Record<string, string>; credentials?: unknown } }[];
    }[];
  };

  /** What an editor block sends: the settings blob for its `param` plus the parameters its submit names (see EditorBlock). */
  const send = (screenId: string, submitIndex: number, pick: Record<string, string>) => {
    const [ed] = editors(spec.screens![screenId].blocks);
    const ctx = { context: { kind: 'container', name: 'web', id: 'c'.repeat(64), destination_id: MIGRATED } };
    const values = { ...editorInitial(ed.fields, ctx), ...pick };
    const submit = ed.submits![submitIndex];
    const action = allActions().find(a => a.id === submit.action)!;
    const { params } = editorSubmitParams(
      action as unknown as Parameters<typeof editorSubmitParams>[0], submit, ed.param, ed.fields, values, ctx,
    );
    return { action, params: params as Record<string, unknown> };
  };

  it('backs up to the destination the Back up dialog names, and never puts it in the settings', () => {
    const { params } = send('backup_target', 0, { destination: MIGRATED });
    expect(params.destination).toBe(MIGRATED);
    expect(String(params.settings)).not.toContain('destination=');
    expect(() => validateParamValues(spec.scripts!.backup_run.params, params)).not.toThrow();
    // untouched, the select means "the server's default"
    expect(send('backup_target', 0, {}).params.destination).toBe('auto');
  });

  it('restores from the destination the snapshot came from, and never puts it in the settings', () => {
    const { params } = send('restore_backup', 0, {});
    expect(params.destination).toBe(MIGRATED);
    expect(String(params.settings)).not.toContain('destination=');
    expect(() => validateParamValues(spec.scripts!.backup_restore.params, params)).not.toThrow();
  });

  it('deploys a stack with the Git credential the dialog pins', () => {
    for (const screenId of ['stack_new', 'stack_edit']) {
      const [ed] = editors(spec.screens![screenId].blocks);
      expect(ed.submits!.length).toBe(2);
      for (let i = 0; i < ed.submits!.length; i += 1) {
        const { params } = send(screenId, i, { source: 'git', credential: UUID });
        expect(params.credential, `${screenId} submit ${i}`).toBe(UUID);
      }
    }
  });

  it('accepts every credential entry id the store writes as a parameter', () => {
    for (const script of Object.values(spec.scripts ?? {})) {
      for (const [name, spec2] of Object.entries(script.params ?? {})) {
        if (name !== 'credential' && name !== 'destination') continue;
        expect((spec2 as { pattern?: string }).pattern, name).toBeDefined();
      }
    }
    for (const action of allActions()) for (const [name, p] of Object.entries(action.params ?? {})) {
      if (name !== 'credential' && name !== 'destination') continue;
      for (const id of [MIGRATED, UUID]) {
        expect(() => validateParamValues({ [name]: p }, { [name]: id }), `${action.id}.${name} = ${id}`).not.toThrow();
      }
      expect(() => validateParamValues({ [name]: p }, { [name]: 'two words' })).toThrow();
    }
  });

  it('takes a backup before every image update, with the destination it resolves', () => {
    const want = [{ kind: 'backup_destination', entry: 'destination', default: true }];
    for (const id of ['container_update_backup', 'stack_update_images_backup']) {
      const action = allActions().find(a => a.id === id)!;
      expect(action.variants!.length).toBeGreaterThan(0);
      for (const v of action.variants!) {
        expect(v.before?.script, id).toBe('backup_run');
        expect(v.before?.credentials, `${id} -> ${v.script}`).toEqual(expect.arrayContaining(want));
      }
    }
  });
});

describe('the Docker manager file identity panel', () => {
  const screen = () => spec.screens!.container;
  const tabs = () => (screen().blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>).tabs;
  const identity = () => tabs().find(t => t.id === 'identity')!.blocks;
  const action = (id: string) => spec.actions.find(a => a.id === id)!;

  const full = () => ({
    checkedAt: '2026-12-17T08:00:00Z', mode: 'full', complete: true, partial: false,
    allUnreadable: false, noFolders: false, elapsedMs: 12, examined: 10,
    counts: { owner: 1, group: 0, mode: 2, modeWider: 1, modeNarrower: 1, total: 2, info: 1 }, note: null,
  });
  const quick = () => ({
    checkedAt: '2026-12-17T09:00:00Z', mode: 'quick', complete: true, partial: false,
    allUnreadable: false, noFolders: false, elapsedMs: 3, examined: 2,
    counts: { owner: 0, group: 0, mode: 0, modeWider: 0, modeNarrower: 0, total: 0, info: 0 }, note: null,
  });

  const ctx = (hasIdentity = true, hasLast = true) => ({
    context: { name: 'web', image: 'nginx:1', state: 'running', status: 'Up 1 minute', ports: '8080:80', compose: 'shop', service: 'web' },
    datasets: {
      identity_last: hasIdentity ? {
        container: 'web', hasIdentity: true,
        expected: { uid: 99, gid: 100, umask: '002', mode: 'env', preset: 'unraid' },
        hasLast,
        full: hasLast ? full() : null,
        quick: hasLast ? quick() : null,
      } : { container: 'web', hasIdentity: false, expected: null, hasLast: false, full: null, quick: null },
      identity_examples: { container: 'web', examples: [
        { path: '/mnt/user/app/data/a.txt', uid: 1000, gid: 1000, mode: '0666', kinds: ['owner', 'mode'], modeNote: 'wider', summary: 'owner 1000, expected 99; mode 0666, expected 0664 (wider)' },
        { path: '/mnt/user/app/data/b.txt', uid: 99, gid: 100, mode: '0600', kinds: ['mode'], modeNote: 'narrower', summary: 'mode 0600, expected 0664 (narrower)' },
      ] },
    },
  });
  const section = (title: string) => identity().find(b => b.type === 'section' && b.title === title) as Extract<Block, { type: 'section' }>;
  const sectionKv = (title: string) => section(title).blocks.find(b => b.type === 'kv') as Extract<Block, { type: 'kv' }>;
  const allBlocks = (): Block[] => identity().flatMap(b => b.type === 'section' ? [b, ...b.blocks] : [b]);

  it('is a tab on the container screen with the expected identity, both checks and their buttons', () => {
    expect(tabs().map(t => t.id)).toEqual(['overview', 'identity']);
    expect(screen().load).toMatchObject({ identity_last: { dataset: 'identity_last' }, identity_examples: { dataset: 'identity_examples' } });
    const blocks = identity();
    expect(blocks.filter(b => b.type === 'text').map(b => b.text)).toContain('This only reports. Bosun does not change your files.');
    const kv = blocks.find(b => b.type === 'kv') as Extract<Block, { type: 'kv' }>;
    expect(kv.items.map(i => i.label)).toEqual(['Owner', 'Umask', 'Umask', 'Mode', 'Preset']);
    expect(section('Full check').blocks.some(b => b.type === 'kv')).toBe(true);
    expect(section('Quick check (new files only)').blocks.some(b => b.type === 'kv')).toBe(true);
    expect(sectionKv('Full check').items.map(i => i.label)).toEqual(expect.arrayContaining(['Checked', 'Entries examined', 'Result', 'Mismatched files']));
    const editor = blocks.find(b => b.type === 'editor') as Extract<Block, { type: 'editor' }>;
    expect(editor.submits.map(s => s.action)).toEqual(['identity_audit', 'identity_audit']);
    expect(editor.submits.map(s => s.params)).toEqual([
      { name: 'context.name', mode: 'literal:quick' },
      { name: 'context.name', mode: 'literal:full' },
    ]);
    expect(editor.submits.map(s => s.label)).toEqual(['Check new files now', 'Check everything']);
    const view = blocks.find(b => b.type === 'view') as Extract<Block, { type: 'view' }>;
    expect(view.path).toBe('datasets.identity_examples.examples');
    expect((view.view as { columns?: { title: string }[] }).columns?.map(c => c.title)).toEqual(['File', 'Problem', 'Info', 'Mode', 'Owner', 'Group']);
    expect(blocks.filter(b => b.type === 'text').map(b => b.text)).toContain('Check everything can take a while on large folders.');
    expect(blocks.filter(b => b.type === 'text').map(b => b.text)).toContain('Stricter permissions are normal for files an app creates itself; they only matter if you need group members to write there.');
  });

  it('renders every visible path from the datasets and fills the examples table', () => {
    const c = ctx();
    for (const b of allBlocks()) {
      if (b.when && !evalCond(b.when, c)) continue;
      if (b.type === 'view') {
        const rows = getPath(c, b.path ?? '');
        expect(Array.isArray(rows)).toBe(true);
        expect((rows as unknown[]).length).toBe(2);
      }
      if (b.type === 'kv') for (const item of b.items) {
        if (item.when && !evalCond(item.when, c)) continue;
        expect(fillTemplate(item.value ?? '', c), item.label).not.toContain('{');
      }
      if (b.type === 'notice') expect(fillTemplate(b.text, c)).not.toContain('{');
    }
    const c2 = ctx(false, false);
    delete (c2.datasets as { identity_examples?: unknown }).identity_examples;
    const noIdentity = identity().find(b => b.type === 'text' && b.when && 'field' in b.when && b.when.field === 'datasets.identity_last.hasIdentity')!;
    expect(evalCond(noIdentity.when!, c2)).toBe(true);
    const editor = identity().find(b => b.type === 'editor')!;
    expect(evalCond(editor.when!, c2)).toBe(false);
    const view = identity().find(b => b.type === 'view')!;
    expect(evalCond(view.when!, c2)).toBe(false);
  });

  it('shows both checks with their timestamps and keeps the full result when a quick result is newer', () => {
    const c = ctx();
    const f = c.datasets.identity_last.full as Record<string, unknown>;
    const q = c.datasets.identity_last.quick as Record<string, unknown>;
    f.counts = { owner: 3, group: 0, mode: 0, modeWider: 0, modeNarrower: 0, total: 3, info: 0 };
    q.counts = { owner: 0, group: 0, mode: 0, modeWider: 0, modeNarrower: 0, total: 0, info: 0 };
    expect(evalCond(section('Full check').when!, c)).toBe(true);
    expect(evalCond(section('Quick check (new files only)').when!, c)).toBe(true);
    const fkv = sectionKv('Full check');
    const qkv = sectionKv('Quick check (new files only)');
    expect(fkv.items.find(i => i.label === 'Checked')!.value).toBe('{datasets.identity_last.full.checkedAt}');
    expect(qkv.items.find(i => i.label === 'Checked')!.value).toBe('{datasets.identity_last.quick.checkedAt}');
    expect(fillTemplate(fkv.items.find(i => i.label === 'Mismatched files')!.value!, c)).toBe('3');
    expect(fillTemplate(qkv.items.find(i => i.label === 'Mismatched files')!.value!, c)).toBe('0');
    expect(fillTemplate(fkv.items.find(i => i.label === 'Too open (wider)')!.value!, c)).toBe('0');
    expect(fillTemplate(fkv.items.find(i => i.label === 'Stricter than expected (info)')!.value!, c)).toBe('0');
    expect(fkv.items.find(i => i.label === 'Too open (wider)')!.tone).toEqual({ danger: { field: 'datasets.identity_last.full.counts.modeWider', gt: 0 } });
    expect(fkv.items.find(i => i.label === 'Stricter than expected (info)')!.emphasis).toBe('muted');
  });

  it('says a partial full check is partial and shows its note', () => {
    const c = ctx();
    const f = c.datasets.identity_last.full as Record<string, unknown>;
    f.partial = true;
    f.note = '1 folder(s) could not be read by the Bosun account, so they were not checked';
    const kv = sectionKv('Full check');
    const complete = kv.items.find(i => i.label === 'Result' && i.value === 'Complete')!;
    const partial = kv.items.find(i => i.label === 'Result' && i.value?.startsWith('Partial'))!;
    expect(evalCond(complete.when!, c)).toBe(false);
    expect(evalCond(partial.when!, c)).toBe(true);
    type NoticeBlock = Extract<Block, { type: 'notice' }>;
    const warning = section('Full check').blocks.find(b => b.type === 'notice' && (b as NoticeBlock).level === 'warning') as NoticeBlock;
    expect(evalCond(warning.when!, c)).toBe(true);
    expect(fillTemplate(warning.text, c)).toContain('could not be read');
  });

  it('explains unreadable volume folders and containers with no writable folders', () => {
    const c = ctx();
    const f = c.datasets.identity_last.full as Record<string, unknown>;
    const text = (title: string, prefix: string) => section(title).blocks.find(b => b.type === 'text' && b.text.startsWith(prefix))!;
    const unreadable = text('Full check', "Bosun's account cannot read");
    const noFolders = text('Full check', 'This container has no writable folders to check.');
    f.allUnreadable = true;
    f.partial = true;
    expect(evalCond(unreadable.when!, c)).toBe(true);
    expect(evalCond(noFolders.when!, c)).toBe(false);
    f.allUnreadable = false;
    f.partial = false;
    f.noFolders = true;
    expect(evalCond(unreadable.when!, c)).toBe(false);
    expect(evalCond(noFolders.when!, c)).toBe(true);
    const kv = sectionKv('Full check');
    const complete = kv.items.find(i => i.label === 'Result' && i.value === 'Complete')!;
    const empty = kv.items.find(i => i.label === 'Result' && i.value === 'No writable folders to check')!;
    expect(evalCond(complete.when!, c)).toBe(false);
    expect(evalCond(empty.when!, c)).toBe(true);
    type NoticeBlock = Extract<Block, { type: 'notice' }>;
    const warning = section('Full check').blocks.find(b => b.type === 'notice' && (b as NoticeBlock).level === 'warning') as NoticeBlock;
    expect(evalCond(warning.when!, c)).toBe(false);
  });

  it('serves the counts and times to docker.view, and the example paths to docker.manage', () => {
    expect(spec.datasets!.identity_last).toMatchObject({ script: 'identity_last', permission: 'docker.view', target: { kind: 'container', param: 'name' } });
    expect(spec.datasets!.identity_examples).toMatchObject({ script: 'identity_examples', permission: 'docker.manage', target: { kind: 'container', param: 'name' } });
    expect(action('identity_audit')).toMatchObject({
      kind: 'script', permission: 'docker.manage', target: { kind: 'container', param: 'name' }, job: true, result: 'toast',
      invalidates: ['identity_last', 'identity_examples'],
    });
    expect(action('identity_audit').params.mode).toMatchObject({ values: ['quick', 'full'], default: 'quick' });
    expect(action('identity_audit').params.name.from).toBe('name');
    expect(action('identity_audit').variants?.[0].args).toEqual({ mode: 'param.mode' });
  });

  it('opens the container screen from the list and the Manage table, and shows the badge', () => {
    const list = ((spec.view.blocks ?? []).find(b => b.type === 'view') as Extract<Block, { type: 'view' }>).view as { open?: string; row?: { badge?: string; badgeTitle?: string; actions?: string[] } };
    expect(list.open).toBe('container');
    expect(list.row?.badge).toBe('{identity}');
    expect(list.row?.badgeTitle).toBe('{identityDetail}');
    expect(spec.data.map).toMatchObject({ identity: 'Identity', identity_detail: 'IdentityDetail' });
    expect(list.row?.actions).toContain('container');
    const manage = spec.screens!.manage;
    const mtabs = (manage.blocks.find(b => b.type === 'tabs') as Extract<Block, { type: 'tabs' }>).tabs;
    const table = (mtabs.find(t => t.id === 'containers')!.blocks.find(b => b.type === 'view') as Extract<Block, { type: 'view' }>).view as {
      open?: string; rowActions?: string[]; columns?: { title: string; value: string }[];
    };
    expect(table.open).toBe('container');
    expect(table.rowActions).toContain('container');
    expect(table.columns?.find(c => c.title === 'Identity')?.value).toBe('{identity}');
    expect(spec.data?.map?.identity).toBe('Identity');
    expect(spec.schedules?.find(s => s.id === 'identity_check')).toMatchObject({ run: { action: 'identity_audit', params: { mode: 'quick' } }, target: 'container' });
    expect(action('container')).toMatchObject({ kind: 'screen', screen: 'container', permission: 'docker.view' });
  });
});
