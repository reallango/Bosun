import { describe, it, expect } from 'vitest';
import { reachabilityMenuLabel, validateReachability } from './spec-reachability';

const actions = [
  { id: 'stop', kind: 'command', permission: 'vm.control', target: { kind: 'vm', param: 'name' } },
  { id: 'start', kind: 'command', permission: 'vm.control', target: { kind: 'vm', param: 'name' } },
];
const datasets = {
  vm_check: { script: 'vm_check', permission: 'vm.view', target: { kind: 'vm', param: 'name' } },
};
const screens = {
  manage: {
    kind: 'page', title: 'Manage',
    blocks: [{ type: 'tabs', tabs: [{ id: 'gates', label: 'Gates', blocks: [{ type: 'gates' }] }] }],
  },
};
const scripts = {
  vm_check: { params: { name: { type: 'string' }, region: { type: 'string', pattern: '^[a-z0-9-]{1,16}$', maxLength: 16 } } },
};
const raw = (over: Record<string, unknown> = {}) => ({
  target: 'vm', check: 'vm_check',
  state: { field: 'vm_state', running: ['up'], missing: ['gone'] },
  start: 'start', stop: 'stop',
  options: { region: { type: 'string', label: 'Region', pattern: '^[a-z0-9-]{1,16}$', maxLength: 16 } },
  settings: { screen: 'manage', tab: 'gates' },
  ...over,
});

const parse = (value: unknown) => validateReachability(value, actions as never, datasets as never, screens as never, scripts as never);

describe('a reachability block', () => {
  it('works for any resource kind the package names, not only a fixed core list', () => {
    const parsed = parse(raw());
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value).toMatchObject({
      target: 'vm', noun: 'vm', check: 'vm_check', start: 'start', stop: 'stop',
      checkParam: 'name', controlParam: 'name',
      state: { field: 'vm_state', running: ['up'], missing: ['gone'] },
      options: { region: { label: 'Region', type: 'string' } },
      settings: { screen: 'manage', tab: 'gates', screenLabel: 'Manage', tabLabel: 'Gates' },
    });
  });

  it('uses the noun the package chooses for its UI language', () => {
    const parsed = parse(raw({ noun: 'machine' }));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value?.noun).toBe('machine');
  });

  it('requires the check and both actions to act on exactly the declared kind', () => {
    expect(parse(raw({ target: undefined }))).toMatchObject({ ok: false, error: expect.stringContaining('target') });
    expect(parse(raw({ target: 'host' }))).toMatchObject({ ok: false, error: expect.stringContaining('dataset that acts on one "host"') });
    expect(parse(raw({ stop: 'nope' }))).toMatchObject({ ok: false, error: expect.stringContaining('runnable actions') });
  });

  it('refuses options the check script does not take, core parameters, and bad settings', () => {
    expect(parse(raw({ options: { zone: { type: 'string' } } }))).toMatchObject({ ok: false, error: expect.stringContaining('parameter of the check script') });
    expect(parse(raw({ options: { url: { type: 'string' } } }))).toMatchObject({ ok: false, error: expect.stringContaining('collides') });
    expect(parse(raw({ settings: { screen: 'manage', tab: 'nope' } }))).toMatchObject({ ok: false, error: expect.stringContaining('must name a tab') });
    const noGates = { ...screens, manage: { ...screens.manage, blocks: [{ type: 'tabs', tabs: [{ id: 'gates', label: 'Gates', blocks: [] }] }] } };
    expect(validateReachability(raw(), actions as never, datasets as never, noGates as never, scripts as never))
      .toMatchObject({ ok: false, error: expect.stringContaining('contain a "gates" block') });
  });

  it('accepts the derived fields a stored manifest carries and recomputes them', () => {
    const parsed = parse(raw({
      checkParam: 'wrong', controlParam: 'wrong',
      settings: { screen: 'manage', tab: 'gates', screenLabel: 'Wrong', tabLabel: 'Wrong' },
    }));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.value).toMatchObject({ checkParam: 'name', controlParam: 'name', settings: { screenLabel: 'Manage', tabLabel: 'Gates' } });
  });

  it('rejects unknown fields rather than silently dropping them', () => {
    expect(parse(raw({ container: 'edge' }))).toMatchObject({ ok: false, error: expect.stringContaining('only knows') });
  });
});


describe('the row menu label', () => {
  it('calls the gate a dependency check, whatever the package calls its resource', () => {
    expect(reachabilityMenuLabel()).toBe('Dependency check…');
  });
});
