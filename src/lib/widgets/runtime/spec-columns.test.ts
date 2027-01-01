import { describe, expect, it } from 'vitest';
import { validateWidgetSpec, type Block } from './spec';
import { secretSettingKeys } from './spec-v2';
import { joinedAliases } from './join';
import { editorFieldsOf } from '../jobs/origin';
import { validateReachability } from './spec-reachability';

/**
 * Level 36 layout: `columns`, `upload`, and a `download` action used as a button (a row action or in a `buttons`
 * block). The rule for `columns` is that everything which walks blocks walks into it: validation, the screens, the
 * dataset references, the actions a person can reach, the public spec and the secrets an editor declares.
 */

const base = (): Record<string, unknown> => ({
  version: 2,
  scripts: {
    // A stream action runs its own script, and every parameter of that script is a parameter of the action.
    put: { as: 'service', linux: 'scripts/put.sh', params: {
      name: { type: 'string', pattern: '^[a-z./]{1,40}$' },
      folder: { type: 'string', pattern: '^[a-z/]{0,20}$', default: '' },
      overwrite: { type: 'boolean', default: false },
      start: { type: 'boolean', default: false },
    } },
    list: { as: 'service', linux: 'scripts/list.sh', params: { base: { type: 'string', pattern: '^[a-z]{1,20}$' } } },
  },
  datasets: {
    files: { script: 'list', permission: 'dk.view', args: { base: 'config.folder' }, cacheSec: 10 },
  },
  data: { source: 'snapshot', section: 'services', permission: 'dk.view' },
  actions: [
    { id: 'upload_file', label: 'Upload', permission: 'dk.run', kind: 'upload', params: {
      name: { type: 'string', pattern: '^[a-z./]{1,40}$' },
      folder: { type: 'string', pattern: '^[a-z/]{0,20}$', default: '' },
      overwrite: { type: 'boolean', default: false },
      start: { type: 'boolean', default: false },
    }, stream: { script: 'put', maxBytes: 2048 } },
    { id: 'download_file', label: 'Download', permission: 'dk.view', kind: 'download', params: {
      name: { type: 'string', pattern: '^[a-z./]{1,40}$' },
    }, stream: { script: 'put' } },
    { id: 'remove', label: 'Remove', permission: 'dk.run', kind: 'script', params: {},
      variants: [{ script: 'put', args: { name: 'literal:gone' } }] },
  ],
  settings: [{ key: 'folder', label: 'Folder', type: 'string', default: 'gcodes' }],
  view: { type: 'layout', blocks: [{ type: 'text', text: 'x' }] },
});

const check = (mutate: (s: any) => void) => { const s = base(); mutate(s); return validateWidgetSpec(s, ['dk.view', 'dk.run'], 'dk'); };
const layout = (blocks: unknown[]) => check(s => { s.view = { type: 'layout', blocks }; });
const columns = (...inner: unknown[]) => layout([{ type: 'columns', columns: inner }]);
const column = (blocks: unknown[], width?: number) => ({ ...(width === undefined ? {} : { width }), blocks });
const upload = (over: object = {}) => ({ type: 'upload', action: 'upload_file', ...over });

describe('the columns block', () => {
  it('holds 2 or 3 columns, each with the width share it asks for', () => {
    expect(columns(column([{ type: 'text', text: 'a' }]), column([{ type: 'text', text: 'b' }])).ok).toBe(true);
    expect(columns(column([{ type: 'text', text: 'a' }]), column([{ type: 'text', text: 'b' }], 2),
      column([{ type: 'text', text: 'c' }])).ok).toBe(true);
    const one = columns(column([{ type: 'text', text: 'a' }]));
    expect(one.ok).toBe(false);
    expect(one.ok ? '' : one.error).toContain('2 or 3 columns');
    expect(columns(...Array.from({ length: 4 }, (_, i) => column([{ type: 'text', text: String(i) }]))).ok).toBe(false);
  });

  it('refuses a width that is not 1, 2 or 3, and says which column it is', () => {
    const zero = columns(column([{ type: 'text', text: 'a' }]), column([{ type: 'text', text: 'b' }], 0));
    expect(zero.ok).toBe(false);
    expect(zero.ok ? '' : zero.error).toMatch(/column 2: "width" must be 1, 2 or 3/);
    expect(columns(column([{ type: 'text', text: 'a' }]), column([{ type: 'text', text: 'b' }], 4)).ok).toBe(false);
    expect(columns(column([{ type: 'text', text: 'a' }]), column([{ type: 'text', text: 'b' }], 1.5)).ok).toBe(false);
    expect(columns(column([{ type: 'text', text: 'a' }]), { width: 1 }).ok).toBe(false);
    expect(columns(column([{ type: 'text', text: 'a' }]), column([])).ok).toBe(false);
  });

  it('cannot hold another columns block, however deep', () => {
    const inner = { type: 'columns', columns: [column([{ type: 'text', text: 'a' }]), column([{ type: 'text', text: 'b' }])] };
    const direct = columns(column([inner]), column([{ type: 'text', text: 'b' }]));
    expect(direct.ok).toBe(false);
    expect(direct.ok ? '' : direct.error).toContain('cannot hold another "columns" block');
    const deep = columns(column([{ type: 'section', title: 'S', blocks: [inner] }]), column([{ type: 'text', text: 'b' }]));
    expect(deep.ok).toBe(false);
  });

  it('validates what is inside a column exactly as it validates a top-level block', () => {
    const unknown = columns(column([{ type: 'buttons', actions: ['nope'] }]), column([{ type: 'text', text: 'b' }]));
    expect(unknown.ok).toBe(false);
    expect(unknown.ok ? '' : unknown.error).toContain('"actions" must list ids of actions this widget declares');
    // A block the layout does not know is refused inside a column too.
    expect(columns(column([{ type: 'nonsense' }]), column([{ type: 'text', text: 'b' }])).ok).toBe(false);
    // And a camera block's keys are checked where it stands, in a column.
    expect(columns(column([{ type: 'camera', mode: 'live' }]), column([{ type: 'text', text: 'b' }])).ok).toBe(true);
  });
});

describe('the upload block', () => {
  it('names one of the widget\'s own upload actions, and nothing else', () => {
    expect(layout([upload()]).ok).toBe(true);
    const wrong = layout([{ type: 'upload', action: 'remove' }]);
    expect(wrong.ok).toBe(false);
    expect(wrong.ok ? '' : wrong.error).toContain('must name one of this widget\'s "upload" actions');
    expect(layout([{ type: 'upload' }]).ok).toBe(false);
  });

  it('takes a label, a file type list, and the action\'s other parameters from the context', () => {
    expect(layout([upload({ label: 'Upload a file', accept: '.gcode,.gco', params: { folder: 'context.folder' } })]).ok).toBe(true);
    expect(layout([upload({ params: { folder: 'literal:prints' } })]).ok).toBe(true);
    expect(layout([upload({ params: { folder: 'folder name' } })]).ok).toBe(false);
    // A parameter the action does not take is refused, with its name.
    const unknown = layout([upload({ params: { printer: 'context.folder' } })]);
    expect(unknown.ok).toBe(false);
    expect(unknown.ok ? '' : unknown.error).toContain('"params" names "printer"');
    // The file name is not the block's to choose: it comes from the file.
    const named = layout([upload({ params: { name: 'context.name' } })]);
    expect(named.ok).toBe(false);
    expect(named.ok ? '' : named.error).toContain(`the file's own name fills the action's "name" parameter`);
    expect(layout([upload({ accept: 'GCode files' })]).ok).toBe(false);
    expect(layout([upload({ accept: '.gcode;rm -rf /' })]).ok).toBe(false);
    expect(layout([upload({ label: 'x'.repeat(41) })]).ok).toBe(false);
  });

  it('replaces on conflict only through a boolean parameter of the action', () => {
    expect(layout([upload({ overwrite: 'overwrite' })]).ok).toBe(true);
    const missing = layout([upload({ overwrite: 'nope' })]);
    expect(missing.ok).toBe(false);
    expect(missing.ok ? '' : missing.error).toContain('"overwrite" must name a boolean parameter');
    // A string parameter cannot be the overwrite flag.
    expect(layout([upload({ overwrite: 'folder' })]).ok).toBe(false);
  });

  it('offers boolean parameters as checkboxes, once each, and never as the overwrite flag', () => {
    expect(layout([upload({ choices: ['start'], overwrite: 'overwrite' })]).ok).toBe(true);
    expect(layout([upload({ choices: ['start', 'start'] })]).ok).toBe(false);
    expect(layout([upload({ choices: ['folder'] })]).ok).toBe(false);
    expect(layout([upload({ choices: ['nope'] })]).ok).toBe(false);
    expect(layout([upload({ choices: ['start'], overwrite: 'start' })]).ok).toBe(false);
    expect(layout([upload({ choices: [] })]).ok).toBe(false);
  });

  it('keeps the widget_id out of the block: it is a scope, not a parameter', () => {
    expect(layout([upload({ params: { widget_id: 'literal:1' } })]).ok).toBe(false);
  });
});

describe('a download action as a button', () => {
  const row = (over: object = {}) => layout([{
    type: 'view',
    view: { type: 'table', columns: [{ title: 'Name', value: '{name}' }],
      row: { title: '{name}', actions: [{ action: 'download_file', params: { name: '{name}' }, ...over }] } },
  }]);

  it('is allowed as a row action and in a buttons block', () => {
    expect(row().ok).toBe(true);
    expect(layout([{ type: 'buttons', actions: ['download_file', 'remove'] }]).ok).toBe(true);
    // The row's own parameters travel to the stream, so the same action can save a different file per row.
    expect(row({ params: { name: '{name}' } }).ok).toBe(true);
  });

  it('may be the picture of a row when its stream is an image', () => {
    const picture = (stream: object) => check(s => {
      s.actions[1].stream = stream;
      s.view = { type: 'list', row: { title: '{name}', image: { action: 'download_file', params: { name: '{name}' } } } };
    });
    expect(picture({ script: 'put' }).ok).toBe(false);
    expect(picture({ script: 'put', type: 'image/png' }).ok).toBe(true);
  });
});

describe('the camera block turns the picture with the browser', () => {
  const camera = (over: object = {}) => layout([{ type: 'camera', mode: 'latest', ...over }]);

  it('takes a quarter turn and a mirror, as numbers or as templates', () => {
    expect(camera({ rotate: 90 }).ok).toBe(true);
    expect(camera({ rotate: '{datasets.summary.camera.rotation}' }).ok).toBe(true);
    expect(camera({ flipX: true, flipY: '{datasets.summary.camera.flipVertical}' }).ok).toBe(true);
    expect(camera({ rotate: 45 }).ok).toBe(false);
    expect(camera({ rotate: 'north' }).ok).toBe(false);
    expect(camera({ flipX: 'yes' }).ok).toBe(false);
    expect(camera({ scale: 2 }).ok).toBe(false);
  });
});

describe('every walker walks into a columns block', () => {
  const inside = (block: unknown) => columns(column([{ type: 'text', text: 'a' }]), column([block as Block]));

  it('the secrets of an editor', () => {
    const spec = check(s => {
      s.view = { type: 'layout', blocks: [{ type: 'columns', columns: [
        { blocks: [{ type: 'editor', title: 'Settings', fields: [{ name: 'api_key', label: 'Key', input: 'textarea', mask: 'secret-names' }], submits: [{ action: 'remove', label: 'Save' }] }] },
        { blocks: [{ type: 'text', text: 'b' }] },
      ] }] };
    });
    expect(spec.ok, spec.ok ? '' : spec.error).toBe(true);
    if (!spec.ok) return;
    const blocks = (spec.value.view as { blocks: Block[] }).blocks;
    expect(secretSettingKeys(blocks)).toEqual(['api_key']);
    // The screen path too: an editor's fields are read for the values a submit keeps.
    expect(editorFieldsOf({ kind: 'page', title: 'T', size: 'md', blocks } as never).map(f => f.name)).toEqual(['api_key']);
  });

  it('the aliases a view joins', () => {
    const spec = layout([{ type: 'columns', columns: [
      { blocks: [{ type: 'view', view: { type: 'table', join: { path: 'datasets.files.rows', on: { name: 'name' }, as: 'joined' }, columns: [{ title: 'A', value: '{joined.a}' }] } }] },
      { blocks: [{ type: 'text', text: 'b' }] },
    ] }]);
    expect(spec.ok, spec.ok ? '' : spec.error).toBe(true);
    if (!spec.ok) return;
    expect(joinedAliases((spec.value.view as { blocks: Block[] }).blocks)).toEqual(new Set(['files']));
  });

  it('the actions a person can reach, and the datasets a screen loads', () => {
    // A screen whose only action and only dataset are inside a column: the reachability check and the dataset load
    // both have to see them, or the action would be unreachable and the dataset never loaded.
    const spec = check(s => {
      s.screens = {
        control: { kind: 'page', title: 'Control', size: 'md', blocks: [{ type: 'columns', columns: [
          { blocks: [{ type: 'buttons', actions: ['remove'] }] },
          { blocks: [{ type: 'view', path: 'datasets.files.files', view: { type: 'table', columns: [{ title: 'Name', value: '{path}' }] } }] },
        ] }] },
      };
      s.menu = [{ id: 'control', label: 'Control', screen: 'control' }];
    });
    expect(spec.ok, spec.ok ? '' : spec.error).toBe(true);
    if (!spec.ok) return;
    const screen = (spec.value.screens as Record<string, { blocks: Block[] }>).control;
    expect(JSON.stringify(screen.blocks)).toContain('datasets.files.files');
    expect(JSON.stringify(screen.blocks)).toContain('remove');
  });

  it('the tab a reachability block names, and the gates block inside it', () => {
    const screen = (blocks: unknown[]) => ({ manage: { kind: 'page', title: 'Manage', blocks } });
    const tabs = [{ type: 'tabs', tabs: [{ id: 'gates', label: 'Gates', blocks: [{ type: 'gates' }] }] }];
    const raw = { target: 'vm', check: 'vm_check', state: { field: 'vm_state', running: ['up'], missing: ['gone'] },
      start: 'start', stop: 'stop', settings: { screen: 'manage', tab: 'gates' } };
    const actions = [
      { id: 'stop', kind: 'command', permission: 'vm.control', target: { kind: 'vm', param: 'name' } },
      { id: 'start', kind: 'command', permission: 'vm.control', target: { kind: 'vm', param: 'name' } },
    ];
    const datasets = { vm_check: { script: 'vm_check', permission: 'vm.view', target: { kind: 'vm', param: 'name' } } };
    const scripts = { vm_check: { params: { name: { type: 'string' } } } };
    const parse = (blocks: unknown[]) => validateReachability(raw as never, actions as never, datasets as never,
      screen(blocks) as never, scripts as never);
    expect(parse(tabs).ok).toBe(true);
    // The same tabs block, one level down inside a column: still the tab the block names, and its gates block.
    const inColumn = [{ type: 'columns', columns: [{ blocks: tabs }, { blocks: [{ type: 'text', text: 'b' }] }] }];
    const parsed = parse(inColumn);
    expect(parsed.ok, parsed.ok ? '' : parsed.error).toBe(true);
    if (parsed.ok) expect(parsed.value?.settings.tabLabel).toBe('Gates');
  });

  it('an upload block inside a column reaches the same checks', () => {
    const bad = columns(column([upload({ params: { folder: 'context.x' } })]), column([{ type: 'text', text: 'b' }]));
    expect(bad.ok).toBe(true);
    const wrong = columns(column([upload({ action: 'remove' })]), column([{ type: 'text', text: 'b' }]));
    expect(wrong.ok).toBe(false);
    expect(wrong.ok ? '' : wrong.error).toContain('must name one of this widget\'s "upload" actions');
  });

  it('the upload block is only for a screen or a view, and its action is one the package owns', () => {
    // An upload block in a widget view is fine; the action it names must belong to this widget.
    expect(layout([upload()]).ok).toBe(true);
    const foreign = check(s => {
      s.view = { type: 'layout', blocks: [upload({ action: 'download_file' })] };
    });
    expect(foreign.ok).toBe(false);
  });
});
