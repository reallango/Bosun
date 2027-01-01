/**
 * Level 36 in the validator: `spec.camera` (one long-running frame script, its settings, its permission, when Bosun
 * records and the status dataset), the camera block, and the small picture a list row or table column may show.
 *
 * A camera's arguments come only from the widget's stored settings, so the validator refuses a script parameter that
 * nobody fills, and refuses a caller-chosen interval: Bosun alone decides how often a camera is asked.
 */
import { describe, it, expect } from 'vitest';
import { validateWidgetSpec } from './spec';

const PERMS = ['pkg.view', 'pkg.camera'];

/** A version 2 package with one frame script, one status dataset and one image download action. */
const spec = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 2,
  data: { source: 'command', script: 'busy', as: 'service', parse: 'json', permission: 'pkg.view' },
  view: { type: 'layout', blocks: [{ type: 'camera', mode: 'live' }] },
  scripts: {
    busy: { as: 'service', linux: 'scripts/busy.sh', params: {} },
    frames: {
      as: 'service', linux: 'scripts/frames.sh',
      params: {
        url: { type: 'string', pattern: '^https?://.+$' },
        name: { type: 'string', pattern: '^[a-z]*$', default: 'front' },
        interval_ms: { type: 'number', min: 100, max: 5000 },
        count: { type: 'number', min: 0, max: 100000 },
      },
    },
    summary: { as: 'service', linux: 'scripts/summary.sh', params: {} },
    thumb: { as: 'service', linux: 'scripts/frames.sh', params: { path: { type: 'string', pattern: '^/.+$' } } },
  },
  datasets: { summary: { script: 'summary', permission: 'pkg.view' } },
  actions: [{
    id: 'thumb', label: 'Picture', kind: 'download', permission: 'pkg.view', as: 'service', command: '', timeoutSec: 30,
    params: { path: { type: 'string', pattern: '^/.+$' } }, result: 'none', after: 'none',
    stream: { script: 'thumb', maxBytes: 5_000_000, timeoutSec: 30, type: 'image/jpeg' },
  }],
  camera: {
    script: 'frames', args: { url: 'config.url' }, permission: 'pkg.camera',
    when: { field: 'config.camera', equals: true },
    record: { when: { field: 'data.flags.busy', equals: 1 }, everySec: 'config.camera_every_sec', keepEverySec: 60, keepDays: 7, maxMb: 500 },
    status: 'summary',
  },
  ...over,
});

const validate = (s: unknown) => validateWidgetSpec(s, PERMS);

function accepted(s: unknown) {
  const r = validate(s);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

function refused(s: unknown): string {
  const r = validate(s);
  if (r.ok) throw new Error('expected the spec to be refused');
  return r.error;
}

describe('spec.camera', () => {
  it('accepts a camera whose arguments all come from the settings', () => {
    const v = accepted(spec());
    expect(v.camera).toEqual({
      script: 'frames', args: { url: 'config.url' }, permission: 'pkg.camera',
      when: { field: 'config.camera', equals: true },
      record: { when: { field: 'data.flags.busy', equals: 1 }, everySec: 'config.camera_every_sec', keepEverySec: 60, keepDays: 7, maxMb: 500 },
      status: 'summary',
    });
  });

  it('accepts a camera with the bare minimum: a script whose parameters all have defaults, and a permission', () => {
    const withDefaults = spec();
    const scripts = withDefaults.scripts as Record<string, { params: Record<string, unknown> }>;
    scripts.frames.params.url = { type: 'string', pattern: '^https?://.+$', default: 'http://camera.local/frame.jpg' };
    const v = accepted({ ...withDefaults, camera: { script: 'frames', permission: 'pkg.camera' } });
    expect(v.camera).toEqual({ script: 'frames', permission: 'pkg.camera' });
  });

  it('refuses a script parameter that nobody fills', () => {
    const camera = { script: 'frames', args: {}, permission: 'pkg.camera' };
    expect(refused(spec({ camera }))).toContain('"url"');
  });

  it('refuses a caller-chosen interval or count', () => {
    const camera = { script: 'frames', args: { url: 'config.url', interval_ms: 'config.interval' }, permission: 'pkg.camera' };
    expect(refused(spec({ camera }))).toContain('may not set "interval_ms"');
    const count = { script: 'frames', args: { url: 'config.url', count: 'config.count' }, permission: 'pkg.camera' };
    expect(refused(spec({ camera: count }))).toContain('may not set "count"');
  });

  it('refuses an argument that is not a stored setting', () => {
    const camera = { script: 'frames', args: { url: 'data.url' }, permission: 'pkg.camera' };
    expect(refused(spec({ camera }))).toContain('must be a setting such as "config.url"');
  });

  it('refuses a permission the package does not declare', () => {
    expect(refused(spec({ camera: { script: 'frames', args: { url: 'config.url' }, permission: 'pkg.other' } })))
      .toContain('camera.permission must be one of the permissions this package declares');
  });

  it('refuses a script that is not in the package', () => {
    expect(refused(spec({ camera: { script: 'nope', permission: 'pkg.camera' } }))).toContain('must name one of the package scripts');
  });

  it('refuses a status dataset that does not exist', () => {
    const camera = { script: 'frames', args: { url: 'config.url' }, permission: 'pkg.camera', status: 'nope' };
    expect(refused(spec({ camera }))).toContain('camera.status must name one of the widget datasets');
  });

  it('refuses a recording time that is neither a number nor a setting', () => {
    const bad = { script: 'frames', args: { url: 'config.url' }, permission: 'pkg.camera', record: { everySec: 'soon' } };
    expect(refused(spec({ camera: bad }))).toContain('camera.record.everySec must be a number');
  });

  it('refuses a recording setting it does not know', () => {
    const bad = { script: 'frames', args: { url: 'config.url' }, permission: 'pkg.camera', record: { keepForever: true } };
    expect(refused(spec({ camera: bad }))).toContain('is not a recording setting');
  });

  it('needs spec version 2', () => {
    const v1 = { ...spec(), version: 1 };
    expect(refused(v1)).toContain('needs spec version 2');
  });
});

describe('the camera block', () => {
  it('accepts live and latest, with and without the history strip', () => {
    for (const mode of ['live', 'latest']) {
      const v = accepted(spec({ view: { type: 'layout', blocks: [{ type: 'camera', mode, history: true }] } }));
      expect(v.view.blocks).toEqual([{ type: 'camera', mode, history: true }]);
    }
  });

  it('shows the live view when no mode is given', () => {
    const v = accepted(spec({ view: { type: 'layout', blocks: [{ type: 'camera' }] } }));
    expect(v.view.blocks).toEqual([{ type: 'camera', mode: 'live', history: false }]);
  });

  it('refuses a mode it does not know', () => {
    expect(refused(spec({ view: { type: 'layout', blocks: [{ type: 'camera', mode: 'video' }] } }))).toContain('"mode" must be "live" or "latest"');
  });

  it('refuses a key a camera block does not have', () => {
    expect(refused(spec({ view: { type: 'layout', blocks: [{ type: 'camera', dataset: 'frames' }] } }))).toContain('is not a camera block key');
  });
});

describe('a small picture in a row or a column', () => {
  const list = (row: Record<string, unknown>) => spec({ view: { type: 'list', row: { title: '{name}', actions: [], ...row } } });

  it('accepts one of the package image download actions with the row as its parameters', () => {
    const v = accepted(list({ image: { action: 'thumb', params: { path: '{path}' } } }));
    expect(v.view.row?.image).toEqual({ action: 'thumb', params: { path: '{path}' } });
  });

  it('refuses an action that is not a download action with an image type', () => {
    const notImage = spec({
      view: { type: 'list', row: { title: '{name}', actions: [], image: { action: 'busy' } } },
    });
    expect(refused(notImage)).toContain('must name a "download" action whose stream.type is an image type');
  });

  it('refuses a parameter the action does not take', () => {
    expect(refused(list({ image: { action: 'thumb', params: { path: '{path}', other: '{x}' } } })))
      .toContain('which the action "thumb" does not take');
  });

  it('refuses an external URL, so a picture only ever comes from Bosun', () => {
    expect(refused(spec({ view: { type: 'list', row: { title: '{n}', actions: [], image: 'https://example.com/a.png' } } })))
      .toContain('"image" must be an object');
  });

  it('works on a table column too', () => {
    const v = accepted(spec({ view: { type: 'table', columns: [{ title: 'Shot', value: '{name}', format: 'text', image: { action: 'thumb', params: { path: '{path}' } } }] } }));
    expect(v.view.columns?.[0].image).toEqual({ action: 'thumb', params: { path: '{path}' } });
  });
});
