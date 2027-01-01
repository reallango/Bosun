/**
 * Level 35 in the validator: `spec.guard` (a read-only check asked before a disruptive action) and `disruptive` on an
 * action. The guard is asked with no caller input, so the validator refuses one that cannot be asked that way.
 */
import { describe, it, expect } from 'vitest';
import { validateWidgetSpec, publicSpec } from './spec';

const PERMS = ['pkg.view', 'pkg.install'];

/** A version 2 package with one dataset script, one action script and a guard. */
const spec = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 2,
  data: { source: 'command', script: 'probe', as: 'service', parse: 'json', permission: 'pkg.view' },
  view: { type: 'text', text: '{output}' },
  scripts: {
    probe: { as: 'service', linux: 'scripts/probe.sh', params: {} },
    busy: { as: 'service', linux: 'scripts/busy.sh', timeoutSec: 5, params: { target: { type: 'string', pattern: '^[a-z0-9]*$', maxLength: 40, default: '' } } },
    install: { as: 'service', linux: 'scripts/install.sh', params: {} },
  },
  actions: [{ id: 'install', label: 'Install', kind: 'script', permission: 'pkg.install', variants: [{ script: 'install' }], disruptive: true }],
  guard: { script: 'busy' },
  ...over,
});

const validate = (s: unknown) => validateWidgetSpec(s, PERMS);

describe('spec.guard', () => {
  it('accepts a guard whose script can be asked with no caller input', () => {
    const r = validate(spec());
    if (!r.ok) throw new Error(r.error);
    expect(r.value.guard).toEqual({ script: 'busy' });
    expect(r.value.actions[0].disruptive).toBe(true);
  });

  it('keeps args, when and timeoutSec', () => {
    const r = validate(spec({ guard: { script: 'busy', args: { target: 'config.target' }, when: { field: 'config.target', exists: true }, timeoutSec: 12 } }));
    if (!r.ok) throw new Error(r.error);
    expect(r.value.guard).toEqual({ script: 'busy', args: { target: 'config.target' }, when: { field: 'config.target', exists: true }, timeoutSec: 12 });
  });

  it('needs spec version 2', () => {
    const s = spec();
    s.version = 1;
    delete s.scripts;
    delete s.actions;
    expect(validate(s)).toEqual({ ok: false, error: '"guard" needs spec version 2' });
  });

  it('must name one of the package scripts', () => {
    expect(validate(spec({ guard: { script: 'nope' } }))).toEqual({ ok: false, error: 'guard.script must name one of the package scripts' });
    expect(validate(spec({ guard: 'busy' }))).toEqual({ ok: false, error: '"guard" must be an object' });
  });

  it('refuses a script that needs a caller for one of its parameters', () => {
    const s = spec();
    (s.scripts as Record<string, { params: Record<string, unknown> }>).busy.params = { target: { type: 'string', pattern: '^[a-z0-9]*$', maxLength: 40 } };
    expect(validate(s)).toEqual({
      ok: false,
      error: 'the guard script "busy" must take "target" from guard.args or declare a default (a guard is asked without a caller)',
    });
    // ...unless args fills it from a setting.
    s.guard = { script: 'busy', args: { target: 'config.target' } };
    expect(validate(s).ok).toBe(true);
  });

  it('only reads settings of the widget instance for its args', () => {
    expect(validate(spec({ guard: { script: 'busy', args: { target: 'state.x' } } })))
      .toEqual({ ok: false, error: 'guard.args.target must be a setting such as "config.target"' });
    expect(validate(spec({ guard: { script: 'busy', args: { name: 'config.target' } } })))
      .toEqual({ ok: false, error: 'the guard script "busy" has no parameter "name"' });
    expect(validate(spec({ guard: { script: 'busy', args: [] } })))
      .toEqual({ ok: false, error: 'guard.args must map script parameters to settings' });
  });

  it('caps timeoutSec at 1-20 seconds', () => {
    for (const bad of [0, 21, 1.5, '5']) {
      expect(validate(spec({ guard: { script: 'busy', timeoutSec: bad } })).ok).toBe(false);
    }
    for (const good of [1, 20]) expect(validate(spec({ guard: { script: 'busy', timeoutSec: good } })).ok).toBe(true);
  });

  it('takes a condition over config and server only', () => {
    expect(validate(spec({ guard: { script: 'busy', when: { field: 'config.target', equals: 1 } } })).ok).toBe(true);
    expect(validate(spec({ guard: { script: 'busy', when: 42 } })).ok).toBe(false);
  });
});

describe('disruptive', () => {
  it('is only for the kinds that ask a guard', () => {
    const s = spec({ actions: [{ id: 'open', label: 'Shell', kind: 'download', permission: 'pkg.view', disruptive: true, stream: { script: 'probe', type: 'text/plain' } }] });
    expect(validate(s)).toEqual({
      ok: false,
      error: 'action "open": "disruptive" is only for a script or a command action (a power action is always checked)',
    });
  });

  it('is refused on a terminal action, which runs a shell of the person\'s own', () => {
    const s = spec({ actions: [{ id: 'shell', label: 'Shell', kind: 'terminal', permission: 'pkg.view', terminal: { ref: 'name', refPattern: '^[a-z]+$', command: 'docker exec -it {{ref}} sh' }, disruptive: true }] });
    expect(validate(s)).toEqual({
      ok: false,
      error: 'action "shell": "disruptive" is only for a script or a command action (a power action is always checked)',
    });
  });

  it('must be a boolean and needs spec version 2', () => {
    expect(validate(spec({ actions: [{ id: 'install', label: 'Install', kind: 'script', permission: 'pkg.install', variants: [{ script: 'install' }], disruptive: 'yes' }] })).ok).toBe(false);
    const v1 = {
      version: 1,
      data: { source: 'command', command: 'x', permission: 'pkg.view' },
      view: { type: 'text', text: '{output}' },
      actions: [{ id: 'a', label: 'A', permission: 'pkg.install', command: 'x', disruptive: true }],
    };
    expect(validate(v1).ok).toBe(false);
  });

  it('reaches the browser, while the guard script never does', () => {
    const r = validate(spec());
    if (!r.ok) throw new Error(r.error);
    const pub = publicSpec(r.value) as Record<string, unknown>;
    expect(pub).not.toHaveProperty('guard');
    expect((pub.actions as { disruptive?: boolean }[])[0].disruptive).toBe(true);
  });
});
