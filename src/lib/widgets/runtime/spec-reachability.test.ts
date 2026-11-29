import { describe, it, expect } from 'vitest';
import { validateWidgetSpec } from './spec';

const PERMS = ['pkg.view', 'pkg.control'];

const base = (): any => ({
  version: 2,
  data: { source: 'snapshot', section: 'services', permission: 'pkg.view' },
  view: { type: 'text', text: '{name}' },
  actions: [
    { id: 'start', label: 'Start', kind: 'script', as: 'service', permission: 'pkg.control',
      params: { name: { type: 'string', pattern: '^[a-z]+$' } }, variants: [{ script: 'act', args: { op: 'literal:start' } }],
      target: { kind: 'container', param: 'name' } },
    { id: 'stop', label: 'Stop', kind: 'script', as: 'service', permission: 'pkg.control',
      params: { name: { type: 'string', pattern: '^[a-z]+$' } }, variants: [{ script: 'act', args: { op: 'literal:stop' } }],
      target: { kind: 'container', param: 'name' } },
    { id: 'noop', label: 'Noop', as: 'service', command: 'echo hi', permission: 'pkg.view' },
  ],
  scripts: {
    check: { as: 'service', linux: 'scripts/check.sh', params: { name: { type: 'string', pattern: '^[a-z]+$' } } },
    act: { as: 'service', linux: 'scripts/act.sh', params: { op: { type: 'string', values: ['start', 'stop'] } } },
  },
  datasets: {
    reachability_check: { script: 'check', permission: 'pkg.view', target: { kind: 'container', param: 'name' } },
    plain: { script: 'check', permission: 'pkg.view' },
  },
});

const ok = (spec: unknown) => {
  const r = validateWidgetSpec(spec, PERMS);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const errorOf = (spec: unknown): string => {
  const r = validateWidgetSpec(spec, PERMS);
  return r.ok ? '' : r.error;
};

describe('the reachability a widget declares', () => {
  it('accepts a check dataset and the container actions that stop and start it', () => {
    const s = base();
    s.reachability = { check: 'reachability_check', start: 'start', stop: 'stop', target: 'container' };
    expect(ok(s).reachability).toEqual({ check: 'reachability_check', start: 'start', stop: 'stop', target: 'container', checkParam: 'name', controlParam: 'name' });
  });

  it('defaults the target to a container', () => {
    const s = base();
    s.reachability = { check: 'reachability_check', start: 'start', stop: 'stop' };
    expect(ok(s).reachability?.target).toBe('container');
  });

  it('needs spec version 2', () => {
    const s = base();
    s.version = 1;
    s.reachability = { check: 'reachability_check', start: 'start', stop: 'stop' };
    expect(errorOf(s)).toContain('needs spec version 2');
  });

  it('only knows its four keys', () => {
    const s = base();
    s.reachability = { check: 'reachability_check', start: 'start', stop: 'stop', extra: true };
    expect(errorOf(s)).toContain('only knows');
  });

  it('refuses a check that is not a declared dataset or does not act on a container', () => {
    const missing = base();
    missing.reachability = { check: 'nope', start: 'start', stop: 'stop' };
    expect(errorOf(missing)).toContain('must name one of the widget\'s datasets');

    const noTarget = base();
    noTarget.reachability = { check: 'plain', start: 'start', stop: 'stop' };
    expect(errorOf(noTarget)).toContain('must be a dataset that acts on one container');
  });

  it('refuses start or stop actions that are missing, not runnable, or not aimed at a container', () => {
    const missing = base();
    missing.reachability = { check: 'reachability_check', start: 'nope', stop: 'stop' };
    expect(errorOf(missing)).toContain('reachability.start');

    const noTarget = base();
    noTarget.reachability = { check: 'reachability_check', start: 'start', stop: 'noop' };
    expect(errorOf(noTarget)).toContain('acts on one container');
  });

  it('keeps the dataset and action container parameters apart', () => {
    const s = base();
    s.datasets.reachability_check.target.param = 'cid';
    s.scripts.check.params.cid = { type: 'string', pattern: '^[a-z]+$' };
    s.reachability = { check: 'reachability_check', start: 'start', stop: 'stop' };
    expect(ok(s).reachability).toMatchObject({ checkParam: 'cid', controlParam: 'name' });
  });

  it('refuses start and stop with different container parameters', () => {
    const s = base();
    s.actions[1].params.id = { type: 'string', pattern: '^[a-z]+$' };
    s.actions[1].target.param = 'id';
    s.reachability = { check: 'reachability_check', start: 'start', stop: 'stop' };
    expect(errorOf(s)).toContain('same container parameter');
  });

  it('refuses a target other than a container', () => {
    const s = base();
    s.reachability = { check: 'reachability_check', start: 'start', stop: 'stop', target: 'stack' };
    expect(errorOf(s)).toContain('reachability.target');
  });

  it('sends the block to the browser (it holds no commands)', () => {
    const s = base();
    s.reachability = { check: 'reachability_check', start: 'start', stop: 'stop' };
    expect(ok(s).reachability?.check).toBe('reachability_check');
  });
});
