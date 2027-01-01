import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { validateWidgetSpec, publicSpec, evalCond, getPath, isNewerVersion } from './spec';
import { cond } from './spec-util';
import type { Block } from './spec-v2';
import { validateManifest, scriptFilesOf, validateScriptFiles, manifestToJson } from '@/lib/widgets/package-manifest';
import { extractMetrics } from './data';

const dir = path.join(process.cwd(), 'widgets');
const draft = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, name, 'manifest.json'), 'utf8'));

/** A script file for every script a package names (only the checks of the manifest are under test here, not the scripts). */
const dummyFiles = (m: ReturnType<typeof validateManifest> & { ok: true }) =>
  Object.fromEntries(scriptFilesOf(m.value).map(f => [f, '# placeholder\n']));

describe('the three ported packages (Ollama, OS Update Check, Custom Command)', () => {
  for (const name of ['ollama', 'updates', 'commands']) {
    it(`${name} is a valid version 2 package whose script files can be checked`, () => {
      const m = validateManifest(draft(name));
      if (!m.ok) throw new Error(m.error);
      expect(m.value.widgets[0].spec?.version).toBe(2);
      expect(scriptFilesOf(m.value).length).toBeGreaterThan(0);
      expect(validateScriptFiles(m.value, dummyFiles(m)).ok).toBe(true);
      // It survives being stored and read back.
      expect(validateManifest(manifestToJson(m.value)).ok).toBe(true);
    });
  }

  it('Ollama needs the script files it names, and says which is missing', () => {
    const m = validateManifest(draft('ollama'));
    if (!m.ok) throw new Error(m.error);
    const files = dummyFiles(m);
    delete files['scripts/dk_recreate.sh'];
    expect(validateScriptFiles(m.value, files)).toEqual({ ok: false, error: 'the package does not contain the script file "scripts/dk_recreate.sh"' });
    expect(validateScriptFiles(m.value, { ...dummyFiles(m), 'scripts/status.sh': '   ' }).ok).toBe(false);
  });

  it('Ollama declares what it contacts and what it detects', () => {
    const m = validateManifest(draft('ollama'));
    if (!m.ok) throw new Error(m.error);
    expect(m.value.network).toEqual(['api.github.com']);
    const spec = m.value.widgets[0].spec!;
    expect(spec.state?.script).toBe('detect');
    expect(spec.lookups?.latest.ttlSec).toBe(21600);
    expect(spec.actions.filter(a => a.job).map(a => a.id).sort()).toEqual(['install', 'install_host', 'pull', 'set_context_length', 'set_max_loaded', 'update']);
    expect(spec.view.type).toBe('layout');
  });

  it('Custom Command takes its command and interval from instance settings and guards the command with a permission', () => {
    const m = validateManifest(draft('commands'));
    if (!m.ok) throw new Error(m.error);
    const data = m.value.widgets[0].spec!.data;
    expect(data).toMatchObject({ source: 'command', script: 'run', args: { command: 'config.command' }, cacheSecFrom: 'config.interval' });
    const schema = JSON.parse(String(m.value.widgets[0].columns.config_schema));
    expect(schema.find((f: { key: string }) => f.key === 'command').requires_permission).toBe('commands.run');
  });

  it('OS Update Check collects slowly, stores the result of "check now" and installs as a job', () => {
    const m = validateManifest(draft('updates'));
    if (!m.ok) throw new Error(m.error);
    const spec = m.value.widgets[0].spec!;
    expect(spec.data).toMatchObject({ cacheSec: 21600, initialDelaySec: 60, timeoutSec: 600 });
    expect(spec.actions.find(a => a.id === 'check_now')).toMatchObject({ job: true, stores: 'data' });
    expect(spec.actions.find(a => a.id === 'install')).toMatchObject({ job: true, after: 'refresh', disruptive: true });
    expect(spec.actions.find(a => a.id === 'install_unraid')).toMatchObject({ disruptive: true });
    // A restart goes through the power path, which is always checked; it is not a disruptive action of its own.
    expect(spec.actions.find(a => a.id === 'restart_now')).toMatchObject({ power: 'restart' });
    expect(spec.actions.find(a => a.id === 'restart_now')?.disruptive).toBeUndefined();
    expect(m.value.requires?.api).toBe(35);
  });

  it('OS Update Check offers "Restart now" next to the restart notice', () => {
    const m = validateManifest(draft('updates'));
    if (!m.ok) throw new Error(m.error);
    const spec = m.value.widgets[0].spec!;
    expect(spec.actions.find(a => a.id === 'restart_now')).toMatchObject({
      label: 'Restart now', kind: 'power', power: 'restart', permission: 'power.restart',
      confirm: { destructive: true }, when: { field: 'data.rebootRequired', equals: true },
    });
    const blocks = spec.view.blocks ?? [];
    const notice = blocks.findIndex(b => b.type === 'notice' && (b as { text?: string }).text === 'Restart required.');
    expect(notice).toBeGreaterThanOrEqual(0);
    expect(blocks[notice + 1]).toMatchObject({ type: 'buttons', actions: ['check_now', 'install', 'install_unraid', 'restart_now'] });
  });

  it('a manifest cannot reach a host it did not declare, nor require a permission it does not have', () => {
    const d = draft('ollama');
    d.network = [];
    expect(validateManifest(d)).toMatchObject({ ok: false, error: expect.stringContaining('api.github.com') });
    const c = draft('commands');
    c.widgets[0].config_schema[0].requires_permission = 'commands.nope';
    expect(validateManifest(c)).toMatchObject({ ok: false, error: expect.stringContaining('commands.nope') });
  });

  it('the browser is never sent scripts, the state probe, lookups or script arguments', () => {
    const m = validateManifest(draft('ollama'));
    if (!m.ok) throw new Error(m.error);
    const pub = publicSpec(m.value.widgets[0].spec!) as unknown as Record<string, unknown>;
    expect(pub.scripts).toBeUndefined();
    expect(pub.state).toBeUndefined();
    expect(pub.lookups).toBeUndefined();
    const text = JSON.stringify(pub);
    expect(text).not.toContain('scripts/');
    expect(text).not.toContain('win_control');
    expect(text).not.toContain('literal:');
    // It does get what it needs to choose which actions to show: the conditions of the variants.
    const start = (pub.actions as { id: string; variants: { when?: unknown }[] }[]).find(a => a.id === 'start')!;
    expect(start.variants).toHaveLength(3);
    expect(start.variants[0].when).toBeDefined();
  });
});

const base = (): Record<string, unknown> => ({
  version: 2,
  scripts: { a: { as: 'service', linux: 'scripts/a.sh', params: { name: { type: 'string', pattern: '^[a-z]{1,10}$' } } } },
  data: { source: 'snapshot', section: 'services', permission: 'dk.view' },
  actions: [],
  view: { type: 'text', text: '{x}' },
});
const check = (mutate: (s: any) => void) => { const s = base() as any; mutate(s); return validateWidgetSpec(s, ['dk.view', 'dk.run'], 'dk'); };

describe('version handling', () => {
  it('accepts versions 1 and 2 only, and keeps version 2 features out of version 1', () => {
    expect(check(() => undefined).ok).toBe(true);
    expect(check(s => { s.version = 3; }).ok).toBe(false);
    expect(check(s => { s.version = 1; }).ok).toBe(false);                        // scripts need version 2
    expect(check(s => { s.version = 1; delete s.scripts; }).ok).toBe(true);
    expect(check(s => { s.version = 1; delete s.scripts; s.view = { type: 'layout', blocks: [{ type: 'text', text: 'x' }] }; }).ok).toBe(false);
  });
});

describe('scripts', () => {
  it('need an account, at least one platform file with the right extension, and strict parameters', () => {
    expect(check(s => { delete s.scripts.a.as; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.as = 'root'; }).ok).toBe(false);
    expect(check(s => { delete s.scripts.a.linux; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.linux = 'scripts/a.ps1'; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.windows = 'scripts/a.sh'; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.linux = '../a.sh'; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.linux = '/etc/a.sh'; }).ok).toBe(false);
    expect(check(s => { s.scripts.a.windows = 'win/a.ps1'; }).ok).toBe(true);
    expect(check(s => { s.scripts.a.params.name = { type: 'string' }; }).ok).toBe(false);   // a string needs a pattern or values
    expect(check(s => { s.scripts.a.timeoutSec = 99999; }).ok).toBe(false);
  });
});

describe('state, lookups', () => {
  it('state names a parameterless script, a sane period and typed fields', () => {
    const withState = (state: unknown) => check(s => { s.scripts.p = { as: 'service', linux: 'scripts/p.sh' }; s.state = state; });
    expect(withState({ script: 'p', periodSec: 60, fields: { 'install.kind': 'string', ready: 'boolean' } }).ok).toBe(true);
    expect(withState({ script: 'nope' }).ok).toBe(false);
    expect(withState({ script: 'a' }).ok).toBe(false);                                        // has a parameter
    expect(withState({ script: 'p', periodSec: 5 }).ok).toBe(false);
    expect(withState({ script: 'p', fields: { 'Bad Name': 'string' } }).ok).toBe(false);
    expect(withState({ script: 'p', fields: { ok: 'object' } }).ok).toBe(false);
  });

  it('lookups are plain https GETs of a host name with a path, one capture group and a sane cache time', () => {
    const lk = (l: object) => check(s => { s.lookups = { latest: { path: 'tag_name', ttlSec: 3600, ...l } }; });
    expect(lk({ url: 'https://api.github.com/repos/a/b/releases/latest', match: '(\\d+\\.\\d+\\.\\d+)' }).ok).toBe(true);
    expect(lk({ url: 'http://api.github.com/x' }).ok).toBe(false);
    expect(lk({ url: 'https://user:pw@api.github.com/x' }).ok).toBe(false);
    expect(lk({ url: 'https://api.github.com:8443/x' }).ok).toBe(false);
    expect(lk({ url: 'https://127.0.0.1/x' }).ok).toBe(false);
    expect(lk({ url: 'https://localhost/x' }).ok).toBe(false);
    expect(lk({ url: 'https://api.github.com/x', match: '\\d+' }).ok).toBe(false);          // no capture group
    expect(lk({ url: 'https://api.github.com/x', match: '(a)(b)' }).ok).toBe(false);        // two
    expect(lk({ url: 'https://api.github.com/x', match: '(' }).ok).toBe(false);             // not a regular expression
    expect(lk({ url: 'https://api.github.com/x', ttlSec: 5 }).ok).toBe(false);
  });
});

describe('script actions', () => {
  const act = (a: object) => check(s => {
    s.actions = [{ id: 'go', label: 'Go', permission: 'dk.run', kind: 'script', params: { name: { type: 'string', pattern: '^[a-z]{1,10}$' } }, variants: [{ script: 'a' }], ...a }];
  });

  it('run a variant of a declared script; every parameter of the script must be supplied', () => {
    expect(act({}).ok).toBe(true);                                                           // "name" comes from the action parameter
    expect(act({ variants: [{ script: 'zzz' }] }).ok).toBe(false);
    expect(act({ variants: [] }).ok).toBe(false);
    expect(act({ params: {} }).ok).toBe(false);                                              // nothing supplies "name"
    expect(act({ params: {}, variants: [{ script: 'a', args: { name: 'state.install.name' } }] }).ok).toBe(true);
    expect(act({ params: {}, variants: [{ script: 'a', args: { name: 'literal:fixed' } }] }).ok).toBe(true);
    expect(act({ variants: [{ script: 'a', args: { other: 'state.x' } }] }).ok).toBe(false);  // not a parameter of the script
    expect(act({ variants: [{ script: 'a', args: { name: 'param.nope' } }] }).ok).toBe(false);
    expect(act({ variants: [{ script: 'a', args: { name: 'x; rm -rf /' } }] }).ok).toBe(false);
  });

  it('may run a preparatory script first, with its own arguments checked like the main one', () => {
    const withBefore = (before: unknown) => check(s => {
      s.scripts.b = { as: 'service', linux: 'scripts/b.sh', params: { name: { type: 'string', pattern: '^[a-z]{1,10}$' } } };
      s.scripts.c = { as: 'service', linux: 'scripts/c.sh', params: { other: { type: 'string', pattern: '^[a-z]{1,10}$' } } };
      s.actions = [{ id: 'go', label: 'Go', permission: 'dk.run', kind: 'script', params: { name: { type: 'string', pattern: '^[a-z]{1,10}$' } }, variants: [{ script: 'a', before }] }];
    });
    expect(withBefore({ script: 'b', args: { name: 'param.name' } }).ok).toBe(true);
    expect(withBefore({ script: 'b', args: { name: 'literal:fixed' } }).ok).toBe(true);
    expect(withBefore({ script: 'nope', args: {} }).ok).toBe(false);
    expect(withBefore({ script: 'b', args: { other: 'param.name' } }).ok).toBe(false);
    expect(withBefore({ script: 'b', args: { name: 'x; rm -rf /' } }).ok).toBe(false);
    expect(withBefore({ script: 'b' }).ok).toBe(true);            // the action parameter of the same name supplies it
    expect(withBefore({ script: 'c' }).ok).toBe(false);           // nothing supplies "other"
    expect(withBefore('b').ok).toBe(false);
    const kept = withBefore({ script: 'b', args: { name: 'param.name' } });
    if (!kept.ok) throw new Error(kept.error);
    expect(kept.value.actions?.[0].variants?.[0].before).toEqual({ script: 'b', args: { name: 'param.name' } });
  });

  it('cannot carry a command, need their own permission, and take only known flags', () => {
    expect(act({ command: 'ls' }).ok).toBe(false);
    expect(act({ windowsCommand: 'dir' }).ok).toBe(false);
    expect(act({ permission: 'dk.unknown' }).ok).toBe(false);
    expect(act({ job: 'yes' }).ok).toBe(false);
    expect(act({ job: true, stores: 'data' }).ok).toBe(true);
    expect(act({ stores: 'file' }).ok).toBe(false);
    expect(act({ confirm: { title: 'Delete {name}?', requireText: '{name}' } }).ok).toBe(true);
    expect(act({ kind: 'script', when: { all: [{ field: 'state.x', equals: 1 }, { not: { field: 'state.y', exists: true } }] } }).ok).toBe(true);
  });

  it('are refused in version 1', () => {
    expect(check(s => { s.version = 1; delete s.scripts; s.actions = [{ id: 'go', label: 'Go', permission: 'dk.run', kind: 'script', variants: [{ script: 'a' }] }]; }).ok).toBe(false);
  });
});

describe('power actions', () => {
  const act = (a: object) => check(s => {
    s.actions = [{ id: 'restart_now', label: 'Restart now', kind: 'power', power: 'restart', confirm: { title: 'Restart {server.name}?', destructive: true }, ...a }];
  });

  it('run Bosun\'s built-in restart with the permission fixed by core', () => {
    const r = act({});
    if (!r.ok) throw new Error(r.error);
    expect(r.value.actions?.[0]).toMatchObject({ kind: 'power', power: 'restart', permission: 'power.restart', command: '', params: {} });
    expect(act({ power: 'shutdown' }).ok).toBe(true);
    expect(act({ power: 'reboot' }).ok).toBe(false);
    expect(act({ power: undefined }).ok).toBe(false);
    // Confirmation is core behaviour, so a package may leave the copy out.
    expect(act({ confirm: undefined }).ok).toBe(true);
  });

  it('cannot set or weaken the permission', () => {
    expect(act({ permission: 'power.restart' }).ok).toBe(true);
    expect(act({ permission: 'dk.run' }).ok).toBe(false);
    expect(act({ permission: 'power.shutdown' }).ok).toBe(false);
  });

  it('cannot carry a command, variants, parameters or a screen', () => {
    expect(act({ command: 'reboot' }).ok).toBe(false);
    expect(act({ windowsCommand: 'shutdown /r' }).ok).toBe(false);
    expect(act({ variants: [{ script: 'a' }] }).ok).toBe(false);
    expect(act({ params: { name: { type: 'string', pattern: '^x$' } } }).ok).toBe(false);
    expect(act({ screen: 'manage' }).ok).toBe(false);
  });

  it('are refused in version 1', () => {
    expect(check(s => {
      s.version = 1;
      delete s.scripts;
      s.actions = [{ id: 'restart_now', label: 'Restart now', kind: 'power', power: 'restart', confirm: { title: 'Restart?' } }];
    }).ok).toBe(false);
  });
});

describe('script data', () => {
  const data = (d: object) => check(s => { s.data = { source: 'command', script: 'a', parse: 'json', permission: 'dk.view', args: { name: 'config.name' }, ...d }; });

  it('gets its parameters from instance settings only', () => {
    expect(data({}).ok).toBe(true);
    expect(data({ args: {} }).ok).toBe(false);                                               // "name" is missing
    expect(data({ args: { name: 'state.x' } }).ok).toBe(false);                              // not an instance setting
    expect(data({ args: { name: 'param.name' } }).ok).toBe(false);
    expect(data({ script: 'nope' }).ok).toBe(false);
  });

  it('may collect rarely and take minutes, and take its interval from a setting', () => {
    expect(data({ cacheSec: 21600, timeoutSec: 600, initialDelaySec: 300 }).ok).toBe(true);
    expect(data({ cacheSec: 999999 }).ok).toBe(false);
    expect(data({ timeoutSec: 901 }).ok).toBe(false);
    expect(data({ cacheSecFrom: 'config.interval' }).ok).toBe(true);
    expect(data({ cacheSecFrom: 'state.interval' }).ok).toBe(false);
  });
});

describe('layout views', () => {
  const layout = (blocks: unknown, actions: object[] = []) => check(s => {
    s.actions = actions;
    s.view = { type: 'layout', blocks };
  });
  const action = { id: 'go', label: 'Go', permission: 'dk.run', kind: 'script', params: { name: { type: 'string', pattern: '^[a-z]{1,10}$' } }, variants: [{ script: 'a' }] };

  it('accept sections with badges, key/value lists, notices, buttons, forms, selects, job progress and embedded views', () => {
    const ok = layout([
      { type: 'section', title: 'Installation', defaultOpen: false, badges: [{ text: 'Update available', color: 'blue', when: { field: 'lookups.latest', newerThan: 'data.version' } }], blocks: [
        { type: 'kv', items: [{ label: 'Kind', value: '{state.install.kind}', format: 'text' }] },
        { type: 'notice', level: 'warning', text: 'Careful', when: { field: 'state.install.kind', equals: 'none' } },
        { type: 'buttons', actions: ['go'] },
        { type: 'select', label: 'Mode', value: 'state.mode', options: [{ value: 'a', label: 'A' }], action: 'go', param: 'name' },
        { type: 'form', fields: [{ name: 'name', label: 'Name', input: 'text' }], submit: { action: 'go', label: 'Apply', params: { name: 'name' } } },
        { type: 'jobProgress' },
      ] },
      { type: 'view', path: 'tags.models', view: { type: 'list', row: { title: '{name}', actions: ['go'] } } },
    ], [action]);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.view.blocks?.[0]).toMatchObject({ type: 'section', defaultOpen: false });
  });

  it('accepts a notice with an action and a dismissal, and refuses half of either', () => {
    const r = layout([{ type: 'notice', level: 'warning', text: 'Rate limited', action: 'go', actionLabel: 'Add login', dismissKey: 'rate', dismissReset: 'data.rate_limited_at' }], [action]);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.view.blocks?.[0]).toMatchObject({ type: 'notice', action: 'go', actionLabel: 'Add login', dismissKey: 'rate', dismissReset: 'data.rate_limited_at' });
    expect(layout([{ type: 'notice', level: 'info', text: 'x', action: 'go' }], [action]).ok).toBe(false);
    expect(layout([{ type: 'notice', level: 'info', text: 'x', actionLabel: 'Go' }], [action]).ok).toBe(false);
    expect(layout([{ type: 'notice', level: 'info', text: 'x', dismissReset: 'data.at' }], [action]).ok).toBe(false);
  });

  it('accepts a credentials block that opens its add dialog', () => {
    const r = validateWidgetSpec({
      version: 2,
      scripts: { a: { as: 'service', linux: 'scripts/a.sh', params: {} } },
      data: { source: 'snapshot', section: 'services', permission: 'dk.view' },
      actions: [],
      view: { type: 'layout', blocks: [{ type: 'credentials', kind: 'registry', open: 'add' }] },
    }, ['dk.view', 'dk.run'], 'dk', ['registry']);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.view.blocks?.[0]).toMatchObject({ type: 'credentials', kind: 'registry', open: 'add' });
  });

  it('accepts a terminal block for an action this widget declares, and refuses a missing action or bad parts', () => {
    const r = layout([{
      type: 'terminal', action: 'go', path: 'data', label: '{name}', detail: '{image}',
      only: { field: 'state', equals: 'running' }, empty: 'No running containers',
    }], [action]);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.view.blocks?.[0]).toMatchObject({
      type: 'terminal', action: 'go', path: 'data', label: '{name}', detail: '{image}',
      only: { field: 'state', equals: 'running' }, empty: 'No running containers',
    });
    expect(layout([{ type: 'terminal', action: 'ghost' }], [action]).ok).toBe(false);
    expect(layout([{ type: 'terminal', action: 'go', path: 'data[0]' }], [action]).ok).toBe(false);
    expect(layout([{ type: 'terminal', action: 'go', only: { nope: 1 } }], [action]).ok).toBe(false);
    expect(layout([{ type: 'terminal', action: 'go', label: 'x'.repeat(121) }], [action]).ok).toBe(false);
  });

  it('refuse unknown block types, actions that do not exist and bad forms', () => {
    expect(layout([{ type: 'iframe', src: 'x' }]).ok).toBe(false);
    expect(layout([{ type: 'buttons', actions: ['ghost'] }], [action]).ok).toBe(false);
    expect(layout([{ type: 'form', fields: [{ name: 'a', label: 'A', input: 'text' }], submit: { action: 'go', label: 'Go', params: { name: 'zzz' } } }], [action]).ok).toBe(false);
    expect(layout([{ type: 'form', fields: [{ name: 'a', label: 'A', input: 'file' }], submit: { action: 'go', label: 'Go' } }], [action]).ok).toBe(false);
    expect(layout([{ type: 'select', label: 'M', value: 'state.m', options: [], action: 'go', param: 'name' }], [action]).ok).toBe(false);
    expect(layout([{ type: 'section', title: 'S', badges: [{ text: 'x', color: 'purple' }], blocks: [{ type: 'text', text: 'x' }] }]).ok).toBe(false);
    expect(layout([]).ok).toBe(false);
  });

  it('are limited in depth and size, and a layout cannot hold another layout', () => {
    const nest = (n: number): unknown => (n === 0 ? [{ type: 'text', text: 'x' }] : [{ type: 'section', title: 's', blocks: nest(n - 1) }]);
    expect(layout(nest(2)).ok).toBe(true);
    expect(layout(nest(5)).ok).toBe(false);
    expect(layout(Array.from({ length: 31 }, () => ({ type: 'text', text: 'x' }))).ok).toBe(false);
    expect(layout([{ type: 'view', view: { type: 'layout', blocks: [{ type: 'text', text: 'x' }] } }]).ok).toBe(false);
  });

  it('take a size class below which a block hides, and keep it', () => {
    const r = layout([{ type: 'text', text: 'x', hideBelow: 'md' }, { type: 'section', title: 's', hideBelow: 'sm', blocks: [{ type: 'text', text: 'y', hideBelow: 'lg' }] }]);
    if (!r.ok) throw new Error(r.error);
    const blocks = r.value.view.blocks!;
    expect(blocks[0].hideBelow).toBe('md');
    expect(blocks[1].hideBelow).toBe('sm');
    expect((blocks[1] as { blocks: { hideBelow?: string }[] }).blocks[0].hideBelow).toBe('lg');
    // Blocks without it stay as they were.
    const plain = layout([{ type: 'text', text: 'x' }]);
    expect(plain.ok && 'hideBelow' in plain.value.view.blocks![0]).toBe(false);
    expect(layout([{ type: 'text', text: 'x', hideBelow: 'xs' }]).ok).toBe(false);
    expect(layout([{ type: 'text', text: 'x', hideBelow: 'huge' }]).ok).toBe(false);
  });

  it('take a tab count and forms or editors that open in a dialog', () => {
    const r = layout([
      { type: 'tabs', tabs: [{ id: 'images', label: 'Images', count: 'datasets.images', blocks: [{ type: 'text', text: 'x' }] }] },
      { type: 'form', open: 'dialog', label: 'Pull image', fields: [{ name: 'ref', label: 'Image', input: 'text' }], submit: { action: 'go', label: 'Pull', params: { name: 'ref' } } },
      { type: 'editor', open: 'dialog', label: 'New volume', fields: [{ name: 'name', label: 'Name', input: 'text' }], submits: [{ action: 'go', label: 'Create' }] },
    ], [action]);
    if (!r.ok) throw new Error(r.error);
    const blocks = r.value.view.blocks!;
    expect(blocks[0]).toMatchObject({ type: 'tabs', tabs: [{ id: 'images', label: 'Images', count: 'datasets.images' }] });
    expect(blocks[1]).toMatchObject({ type: 'form', open: 'dialog', label: 'Pull image' });
    expect(blocks[2]).toMatchObject({ type: 'editor', open: 'dialog', label: 'New volume' });
  });

  it('accept stat tiles with templates, a fixed or conditional tone and a tab of the same screen', () => {
    const r = layout([
      { type: 'tabs', tabs: [
        { id: 'overview', label: 'Overview', blocks: [
          { type: 'stat', items: [
            { label: 'Running', value: '{state.running}', sub: 'of {state.total}', tab: 'containers' },
            { label: 'Stopped', value: '{state.stopped}', tone: 'warning' },
            { label: 'Cache', value: '{state.cache}', tone: { danger: { field: 'state.cache', gt: 10 }, warning: { field: 'state.cache', gt: 0 } } },
          ] },
        ] },
        { id: 'containers', label: 'Containers', blocks: [{ type: 'text', text: 'x' }] },
      ] },
    ]);
    if (!r.ok) throw new Error(r.error);
    const tabs = r.value.view.blocks![0] as Extract<Block, { type: 'tabs' }>;
    const stat = tabs.tabs[0].blocks[0] as Extract<Block, { type: 'stat' }>;
    expect(stat.items.map(i => i.label)).toEqual(['Running', 'Stopped', 'Cache']);
    expect(stat.items[0]).toMatchObject({ tab: 'containers', sub: 'of {state.total}' });
    expect(stat.items[1].tone).toBe('warning');
    expect(stat.items[2].tone).toEqual({ danger: { field: 'state.cache', gt: 10 }, warning: { field: 'state.cache', gt: 0 } });
  });

  it('refuse stat tiles without a value, a bad tone or a tab that does not exist', () => {
    const stat = (item: unknown) => layout([{ type: 'stat', items: [item] }]);
    expect(stat({ label: 'A', value: '{a}' }).ok).toBe(true);
    expect(stat({ label: 'A' }).ok).toBe(false);
    expect(stat({ value: '{a}' }).ok).toBe(false);
    expect(stat({ label: 'A', value: '{a}', tone: 'purple' }).ok).toBe(false);
    expect(stat({ label: 'A', value: '{a}', tone: { purple: { field: 'a', equals: 1 } } }).ok).toBe(false);
    expect(stat({ label: 'A', value: '{a}', tone: { warning: { field: 'a' } } }).ok).toBe(false);
    expect(stat({ label: 'A', value: '{a}', tab: 'Not A Tab' }).ok).toBe(false);
    expect(layout([{ type: 'stat', items: [] }]).ok).toBe(false);
    // A tab link needs a tab in the same screen, even when it sits outside the tab group.
    expect(layout([{ type: 'stat', items: [{ label: 'A', value: '{a}', tab: 'missing' }] }]).ok).toBe(false);
  });

  it('refuse unknown tab counts, open values and a dialog without a label', () => {
    expect(layout([{ type: 'tabs', tabs: [{ id: 'a', label: 'A', count: 'not a path', blocks: [{ type: 'text', text: 'x' }] }] }]).ok).toBe(false);
    expect(layout([{ type: 'tabs', tabs: [{ id: 'a', label: 'A', count: 3, blocks: [{ type: 'text', text: 'x' }] }] }]).ok).toBe(false);
    const form = { type: 'form', fields: [{ name: 'a', label: 'A', input: 'text' }], submit: { action: 'go', label: 'Go' } };
    expect(layout([{ ...form, open: 'page', label: 'New' }], [action]).ok).toBe(false);
    expect(layout([{ ...form, open: 'dialog' }], [action]).ok).toBe(false);
    expect(layout([{ ...form, label: 'New' }], [action]).ok).toBe(false);
    const editor = { type: 'editor', fields: [{ name: 'a', label: 'A', input: 'text' }], submits: [{ action: 'go', label: 'Go' }] };
    expect(layout([{ ...editor, open: 'page', label: 'New' }], [action]).ok).toBe(false);
    expect(layout([{ ...editor, open: 'dialog' }], [action]).ok).toBe(false);
  });

  it('group the fields of an editor into tabs, with validation and a review panel (level 14)', () => {
    const editor = {
      type: 'editor', open: 'dialog', label: 'New container',
      tabs: [{ id: 'basics', label: 'Basics' }, { id: 'advanced', label: 'Advanced' }],
      fields: [
        { name: 'image', label: 'Image', input: 'text', required: true, suggest: { path: 'datasets.images', value: 'ref' } },
        { name: 'name', label: 'Name', input: 'text', tab: 'basics', defaultFrom: { field: 'image', slug: true } },
        { name: 'restart', label: 'Restart', input: 'select', tab: 'basics', default: 'unless-stopped', options: [{ value: 'no', label: 'Never' }, { value: 'unless-stopped', label: 'Unless stopped' }] },
        { name: 'memory', label: 'Memory', input: 'text', tab: 'advanced', validate: 'memory' },
        { name: 'port', label: 'Ports', input: 'rows', tab: 'basics', conflict: { column: 'host_port', path: 'data', value: 'ports' },
          columns: [{ name: 'host_port', label: 'Host port', input: 'number', validate: 'port', advanced: true }, { name: 'container_port', label: 'Container port', input: 'number' }],
          format: [{ col: 'host_port', suffix: ':' }, { col: 'container_port' }], parse: '^(?<host_port>[0-9]+):(?<container_port>[0-9]+)$' },
        { name: 'env', label: 'Environment', input: 'pairs', tab: 'advanced', bulk: 'env', mask: 'secret-names' },
        { name: 'cap_add', label: 'Capabilities', input: 'lines', tab: 'advanced', elevated: { except: ['NET_BIND_SERVICE'] } },
        { name: 'yaml', label: 'Compose', input: 'textarea', tab: 'advanced', validate: 'yaml', templates: [{ label: 'Empty', text: '' }] },
      ],
      submits: [
        { action: 'go', label: 'Create', params: { name: 'name' } },
        { action: 'go', label: 'Create with elevated options', style: 'danger', onlyWhenElevated: true },
      ],
      review: { label: 'Command', preview: { program: 'docker run -d', settings: { name: '--name' }, image: 'image', args: ['image'] } },
    };
    const r = layout([editor], [action]);
    if (!r.ok) throw new Error(r.error);
    const block = r.value.view.blocks![0] as Extract<Block, { type: 'editor' }>;
    expect(block.tabs!.map(t => t.id)).toEqual(['basics', 'advanced']);
    expect(block.fields.find(f => f.name === 'name')!.defaultFrom).toEqual({ field: 'image', slug: true });
    expect(block.fields.find(f => f.name === 'port')!.conflict).toEqual({ column: 'host_port', path: 'data', value: 'ports' });
    expect(block.submits.map(s => [s.label, s.onlyWhenElevated])).toEqual([['Create', undefined], ['Create with elevated options', true]]);
    expect(block.fields.find(f => f.name === 'cap_add')!.elevated).toEqual({ except: ['NET_BIND_SERVICE'] });
    expect(block.review!.preview!.program).toBe('docker run -d');
  });

  it('refuse an editor tab that no field names, an unknown validator and a review of a missing field', () => {
    const base = {
      type: 'editor', tabs: [{ id: 'basics', label: 'Basics' }],
      fields: [{ name: 'a', label: 'A', input: 'text' }],
      submits: [{ action: 'go', label: 'Go' }],
    };
    const bad = (patch: object) => layout([{ ...base, ...patch }], [action]).ok;
    expect(bad({ fields: [{ name: 'a', label: 'A', input: 'text', tab: 'ghost' }] })).toBe(false);
    expect(bad({ fields: [{ name: 'a', label: 'A', input: 'text', validate: 'ip' }] })).toBe(false);
    expect(bad({ fields: [{ name: 'a', label: 'A', input: 'text', defaultFrom: { field: 'a' } }] })).toBe(false);
    expect(bad({ fields: [{ name: 'a', label: 'A', input: 'select', options: [{ value: 'x', label: 'X' }], suggest: { path: 'data', value: 'x' } }] })).toBe(false);
    expect(bad({ fields: [{ name: 'a', label: 'A', input: 'text', templates: [{ label: 'x', text: '' }] }] })).toBe(false);
    expect(bad({ submits: [{ action: 'go', label: 'Go', onlyWhenElevated: true }] })).toBe(false);
    expect(bad({ review: { label: 'R', text: 'ghost' } })).toBe(false);
    expect(bad({ review: { label: 'R', preview: { program: 'docker run', settings: { ghost: '--x' } } } })).toBe(false);
    expect(bad({ tabs: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] })).toBe(false);
    expect(bad({ fields: [{ name: 'a', label: 'A', input: 'pairs', bulk: 'lines' }] })).toBe(false);
  });

  it('refuse an elevated rule that does not fit its field', () => {
    const base = {
      type: 'editor',
      fields: [{ name: 'a', label: 'A', input: 'text' }],
      submits: [{ action: 'go', label: 'Go' }],
    };
    const bad = (fields: object[]) => layout([{ ...base, fields }], [action]).ok;
    expect(bad([{ name: 'a', label: 'A', input: 'text', elevated: true }])).toBe(true);
    expect(bad([{ name: 'a', label: 'A', input: 'text', elevated: 'yes' }])).toBe(false);
    expect(bad([{ name: 'a', label: 'A', input: 'text', elevated: {} }])).toBe(false);
    expect(bad([{ name: 'a', label: 'A', input: 'text', elevated: { values: ['host'] } }])).toBe(false);
    expect(bad([{ name: 'a', label: 'A', input: 'lines', elevated: { except: [] } }])).toBe(false);
    expect(bad([{ name: 'a', label: 'A', input: 'lines', elevated: { values: ['host'] } }])).toBe(false);
    expect(bad([{
      name: 'v', label: 'Volumes', input: 'rows',
      columns: [{ name: 'source', label: 'Source', input: 'text' }, { name: 'target', label: 'Target', input: 'text' }],
      format: [{ col: 'source', suffix: ':' }, { col: 'target' }], parse: '^(?<source>[^:]+):(?<target>.+)$',
      elevated: { pathColumn: 'ghost', paths: ['/etc'] },
    }])).toBe(false);
    expect(bad([{
      name: 'v', label: 'Volumes', input: 'rows',
      columns: [{ name: 'source', label: 'Source', input: 'text' }, { name: 'target', label: 'Target', input: 'text' }],
      format: [{ col: 'source', suffix: ':' }, { col: 'target' }], parse: '^(?<source>[^:]+):(?<target>.+)$',
      elevated: { pathColumn: 'source', paths: ['relative'] },
    }])).toBe(false);
  });
});

describe('conditions', () => {
  const ctx = { state: { install: { kind: 'service', manager: 'nssm' }, count: 3 }, data: { version: '0.40.10' }, lookups: { latest: '0.40.13' } };

  it('combine with all, any and not, and compare numbers and versions', () => {
    expect(evalCond({ all: [{ field: 'state.install.kind', equals: 'service' }, { field: 'state.install.manager', in: ['nssm', 'windows'] }] }, ctx)).toBe(true);
    expect(evalCond({ any: [{ field: 'state.install.kind', equals: 'docker' }, { field: 'state.count', gt: 2 }] }, ctx)).toBe(true);
    expect(evalCond({ not: { field: 'state.install.kind', equals: 'service' } }, ctx)).toBe(false);
    expect(evalCond({ field: 'state.count', gte: 3 }, ctx)).toBe(true);
    expect(evalCond({ field: 'state.count', lt: 3 }, ctx)).toBe(false);
    expect(evalCond({ field: 'state.missing', gt: 0 }, ctx)).toBe(false);
    expect(evalCond({ field: 'lookups.latest', newerThan: 'data.version' }, ctx)).toBe(true);
    expect(evalCond({ field: 'data.version', newerThan: 'lookups.latest' }, ctx)).toBe(false);
    expect(evalCond({ field: 'lookups.nothing', newerThan: 'data.version' }, ctx)).toBe(false);
    expect(isNewerVersion('0.10.0', '0.9.9')).toBe(true);
  });

  it('are validated: exactly one comparison, or exactly one combination', () => {
    expect(cond({ field: 'x', equals: 1, exists: true }, 'c').ok).toBe(false);
    expect(cond({ field: 'x' }, 'c').ok).toBe(false);
    expect(cond({ all: [] }, 'c').ok).toBe(false);
    expect(cond({ all: [{ field: 'x', exists: true }], any: [{ field: 'y', exists: true }] }, 'c').ok).toBe(false);
    expect(cond({ all: [{ field: 'x', exists: true }], field: 'y' }, 'c').ok).toBe(false);
    expect(cond({ field: 'x', gt: 'a' }, 'c').ok).toBe(false);
    expect(cond({ field: 'x', newerThan: 'not a path!' }, 'c').ok).toBe(false);
    let deep: Record<string, unknown> = { field: 'x', exists: true };
    for (let i = 0; i < 6; i++) deep = { not: deep };
    expect(cond(deep, 'c').ok).toBe(false);
  });
});

describe('tracked metrics from a list inside the data', () => {
  it('count the rows at the declared path', () => {
    const metrics = [{ name: 'ollama.loaded', from: { agg: 'count', path: 'ps.models' } }];
    expect(extractMetrics(metrics, { ps: { models: [{ name: 'a' }, { name: 'b' }] } })).toEqual({ 'ollama.loaded': 2 });
    expect(extractMetrics(metrics, { ps: {} })).toEqual({ 'ollama.loaded': 0 });
  });
});

describe('paths into the data', () => {
  it('reaches a key that contains dots, such as a metric name', () => {
    const data = { metrics: { 'cpu.usage': 89.9, 'disk.root_used_pct': 100 } };
    expect(getPath({ data }, 'data.metrics.cpu.usage')).toBe(89.9);
    expect(getPath({ data }, 'data.metrics.disk.root_used_pct')).toBe(100);
  });
  it('still follows nested keys and returns undefined for a missing one', () => {
    const data = { cpu: { usagePercent: 42 }, 'cpu.usage': 7 };
    expect(getPath({ data }, 'data.cpu.usagePercent')).toBe(42);
    expect(getPath({ data }, 'data.cpu.usage')).toBe(7);
    expect(getPath({ data }, 'data.cpu.nope')).toBeUndefined();
  });
});

describe('level 11: adaptive items, footers and info lines', () => {
  const layout = (blocks: unknown[]) => check(s => { s.view = { type: 'layout', blocks }; });
  const stat = (items: unknown[], extra: object = {}) => layout([{ type: 'stat', items, ...extra }]);

  it('allows when and alternatives on stat and gauge items', () => {
    const item = { label: 'Errors', value: '{n}', when: { field: 'n', gt: 0 } };
    const alternatives = { label: 'Uptime', value: '{u}' };
    expect(stat([item, { label: 'Cores', value: '{c}', format: 'percent' }]).ok).toBe(true);
    expect(stat([{ ...item, alternatives: [alternatives] }]).ok).toBe(true);
    expect(stat([{ ...item, alternatives: [] }]).ok).toBe(false);
    expect(stat([{ ...item, alternatives: [{ label: 'x' }] }]).ok).toBe(false);
    expect(layout([{ type: 'gauges', items: [{ label: 'Disk', value: '{p}', when: { field: 'p', gt: 50 }, alternatives: [{ label: 'Fullest', value: '{q}' }] }] }]).ok).toBe(true);
    expect(layout([{ type: 'gauges', items: [{ label: 'Disk', value: '{p}', when: { nope: 1 } }] }]).ok).toBe(false);
  });

  it('validates a footer on stat and gauges, and a standalone info block', () => {
    const footer = [{ label: 'Mounts', value: '{n}' }, { label: 'eth0', value: '{ip}', when: { field: 'ip', exists: true } }];
    expect(stat([{ label: 'Used', value: '{u}' }], { footer }).ok).toBe(true);
    expect(layout([{ type: 'gauges', items: [{ label: 'Disk', value: '{p}' }], footer }]).ok).toBe(true);
    expect(layout([{ type: 'info', items: footer }]).ok).toBe(true);
    expect(layout([{ type: 'info', items: [] }]).ok).toBe(false);
    expect(layout([{ type: 'info', items: [{ label: 'x' }] }]).ok).toBe(false);
    expect(layout([{ type: 'info', items: [{ label: 'x', value: 'y', when: { nope: 1 } }] }]).ok).toBe(false);
    expect(stat([{ label: 'Used', value: '{u}' }], { footer: [] }).ok).toBe(false);
  });

  it('accepts count conditions with a where clause, and rejects a malformed one', () => {
    expect(cond({ count: { path: 'data.items', where: { field: 'state', equals: 'error' } }, gt: 0 }, 'c').ok).toBe(true);
    expect(cond({ count: { path: 'data.items' }, gt: 0 }, 'c').ok).toBe(true);
    expect(cond({ count: { path: 'data.items', where: { count: { path: 'tags' }, gt: 0 } }, gt: 0 }, 'c').ok).toBe(true);
    expect(cond({ count: { path: 'data[0]' } }, 'c').ok).toBe(false);
    expect(cond({ count: 'data.items' }, 'c').ok).toBe(false);
    expect(cond({ count: { path: 'data.items', where: { nope: 1 } } }, 'c').ok).toBe(false);
  });

  it('validates a look min_size and default_size on the spec', () => {
    expect(check(s => { s.looks = { default: 'tiles', options: [{ id: 'tiles', label: 'Tiles', min_size: { w: 2, h: 2 }, default_size: { w: 4, h: 3 } }] }; }).ok).toBe(true);
    expect(check(s => { s.looks = { default: 'tiles', options: [{ id: 'tiles', label: 'Tiles', min_size: { w: 2 } }] }; }).ok).toBe(false);
    expect(check(s => { s.looks = { default: 'tiles', options: [{ id: 'tiles', label: 'Tiles', min_size: { w: 3, h: 3 }, default_size: { w: 2, h: 2 } }] }; }).ok).toBe(false);
  });

  it('accepts meters layout and row conditions', () => {
    expect(layout([{ type: 'meters', path: 'data.cores', shape: 'bar', layout: 'grid', item: { label: '{id}', value: '{usagePercent}', when: { field: 'usagePercent', gte: 50 } } }]).ok).toBe(true);
    expect(layout([{ type: 'meters', path: 'data.cores', shape: 'bar', layout: 'columns', item: { label: '{id}', value: '{usagePercent}' } }]).ok).toBe(true);
    expect(layout([{ type: 'meters', shape: 'bar', layout: 'pie', item: { label: '{x}', value: '{y}' } }]).ok).toBe(false);
    expect(layout([{ type: 'meters', shape: 'ring', item: { label: '{x}', value: '{y}' } }]).ok).toBe(true);
  });
});

describe('level 13: gauges over a list, and a format on info pairs', () => {
  const layout = (blocks: unknown[]) => check(s => { s.view = { type: 'layout', blocks }; });

  it('draws one ring per row with path and item', () => {
    expect(layout([{ type: 'gauges', path: 'data.disks', empty: 'No disk data', item: { label: '{mountPoint}', value: '{usagePercent}', unit: '%', thresholds: { warning: 80 } } }]).ok).toBe(true);
    expect(layout([{ type: 'gauges', items: [{ label: 'CPU', value: '{p}' }] }]).ok).toBe(true);
  });

  it('refuses both forms at once, a missing item and a malformed path', () => {
    expect(layout([{ type: 'gauges', items: [{ label: 'CPU', value: '{p}' }], path: 'data.disks', item: { label: '{m}', value: '{u}' } }]).ok).toBe(false);
    expect(layout([{ type: 'gauges', path: 'data.disks' }]).ok).toBe(false);
    expect(layout([{ type: 'gauges', path: 'data[0]', item: { label: '{m}', value: '{u}' } }]).ok).toBe(false);
  });

  it('accepts a format on an info or footer pair', () => {
    const footer = [{ label: 'Uptime', value: '{s}', format: 'duration' }];
    expect(layout([{ type: 'info', items: footer }]).ok).toBe(true);
    expect(layout([{ type: 'stat', items: [{ label: 'CPU', value: '{p}' }], footer }]).ok).toBe(true);
    expect(layout([{ type: 'info', items: [{ label: 'Uptime', value: '{s}', format: 'nope' }] }]).ok).toBe(false);
  });
});
