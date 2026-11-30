import { beforeEach, describe, expect, it } from 'vitest';
import { clearPageWidgets, listPageWidgets, registerPageWidget } from './page-widgets';

beforeEach(() => clearPageWidgets());

describe('page widgets registry', () => {
  it('lists the widgets registered on the page', () => {
    registerPageWidget('w1', 'cpu_memory', 'tiles');
    registerPageWidget('w2', 'docker_containers', null);
    expect(listPageWidgets()).toEqual([
      { type: 'cpu_memory', look: 'tiles' },
      { type: 'docker_containers', look: null },
    ]);
  });

  it('collapses the same type and look shown twice', () => {
    registerPageWidget('w1', 'cpu_memory', 'tiles');
    registerPageWidget('w2', 'cpu_memory', 'tiles');
    registerPageWidget('w3', 'cpu_memory', 'gauges');
    expect(listPageWidgets()).toEqual([
      { type: 'cpu_memory', look: 'gauges' },
      { type: 'cpu_memory', look: 'tiles' },
    ]);
  });

  it('unregisters one placement and ignores a stale cleanup', () => {
    const remove = registerPageWidget('w1', 'cpu_memory', null);
    registerPageWidget('w2', 'cpu_memory', null);
    remove();
    expect(listPageWidgets()).toEqual([{ type: 'cpu_memory', look: null }]);
    remove();
    expect(listPageWidgets()).toHaveLength(1);
  });
});
