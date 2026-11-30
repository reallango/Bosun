import { describe, it, expect } from 'vitest';
import { joinRows, joinedAliases, matchJoinedRow, type JoinInput, type JoinRow } from './join';
import { sortRows } from './sort';
import { evalCond, getPath } from './spec';
import { matchesQuery } from './row-filter';
import { actionRunsOnRow } from './bulk';
import type { Block } from './spec-v2';

const base: JoinRow[] = [
  { name: 'web', image: 'nginx:1', state: 'running' },
  { name: 'db', image: 'postgres:16', state: 'running' },
];
const updates: JoinRow[] = [
  { container: 'web', image: 'nginx:1', update_available: true, update: 'available', note: 'newer digest', stack: '', service: '' },
  { container: 'db', image: 'postgres:16', update_available: false, update: 'up to date', note: '', stack: '', service: '' },
];
const spec = { path: 'datasets.updates', on: { name: 'container', image: 'image' }, as: 'update' };
const join = (data: unknown, status: JoinInput['status'] = 'ready'): JoinInput => ({ spec, data, status });

describe('a table join', () => {
  it('adds the matching row under "as" and keeps the base fields', () => {
    const rows = joinRows(base, join(updates));
    expect(rows[0]).toMatchObject({ name: 'web', image: 'nginx:1', state: 'running' });
    expect(getPath(rows[0], 'update.note')).toBe('newer digest');
    expect(getPath(rows[1], 'update.update')).toBe('up to date');
  });

  it('leaves a base row without a match alone', () => {
    const rows = joinRows([{ name: 'other', image: 'x' }], join(updates));
    expect(rows).toEqual([{ name: 'other', image: 'x' }]);
    expect(getPath(rows[0], 'update.update_available')).toBeUndefined();
  });

  it('matches only when every "on" pair is equal', () => {
    expect(matchJoinedRow({ a: 'x', b: 1 }, { c: 'x', d: '1' }, { a: 'c', b: 'd' })).toBe(true);
    expect(matchJoinedRow({ a: 'x', b: 2 }, { c: 'x', d: '1' }, { a: 'c', b: 'd' })).toBe(false);
    expect(matchJoinedRow({}, { c: 'x' }, { a: 'c' })).toBe(false);
  });

  it('does not join a row with the same container name but another image', () => {
    const rows = joinRows([{ name: 'web', image: 'nginx:2', state: 'running' }], join(updates));
    expect(rows[0]).toEqual({ name: 'web', image: 'nginx:2', state: 'running' });
  });

  it('keeps the base rows while the other list is loading, missing or failed', () => {
    expect(joinRows(base, join(undefined, 'loading'))).toEqual(base);
    expect(joinRows(base, join(undefined, 'error'))).toEqual(base);
    expect(joinRows(base, join(null))).toEqual(base);
    expect(joinRows(base, undefined)).toEqual(base);
  });

  it('filters on a joined field', () => {
    const rows = joinRows(base, join(updates));
    expect(rows.filter(r => matchesQuery(r, 'newer', ['name', 'image', 'update.note']))).toHaveLength(1);
    expect(matchesQuery(rows[0], 'newer', ['update.note'])).toBe(true);
    expect(matchesQuery(rows[0], 'NEWER', ['update.note'])).toBe(true);
    expect(matchesQuery(rows[0], 'nothing', ['update.note'])).toBe(false);
    expect(matchesQuery(rows[0], 'web', ['name', 'update.note'])).toBe(true);
  });

  it('sorts on a joined field', () => {
    const rows = joinRows(base, join(updates));
    expect(sortRows(rows, 'update.update', 'asc').map(r => r.name)).toEqual(['web', 'db']);
    expect(sortRows(rows, 'update.update', 'desc').map(r => r.name)).toEqual(['db', 'web']);
    // Rows whose joined field is missing sort as empty text, without an error.
    expect(sortRows([...rows, { name: 'solo' }], 'update.update', 'asc').map(r => r.name)).toEqual(['solo', 'web', 'db']);
  });

  it('evaluates "when" on a joined field, including per-row bulk eligibility', () => {
    const rows = joinRows(base, join(updates));
    const cond = { field: 'update.update_available', equals: true };
    expect(rows.map(r => evalCond(cond, r))).toEqual([true, false]);
    const action = {
      id: 'container_update', label: 'Update', when: cond,
      target: { kind: 'container', param: 'name' },
      params: { name: { from: 'update.container' } },
    };
    expect(actionRunsOnRow(action, rows[0])).toBe(true);
    expect(actionRunsOnRow(action, rows[1])).toBe(false);
    // Without the joined row the action's condition is false, so it stays hidden.
    expect(actionRunsOnRow(action, base[0])).toBe(false);
  });

  it('lets an action parameter read a joined field', () => {
    const rows = joinRows(base, join(updates));
    expect(getPath(rows[0], 'update.container')).toBe('web');
    expect(getPath(rows[0], 'update.stack')).toBe('');
    expect(getPath(rows[0], 'update.service')).toBe('');
  });

  it('finds the dataset aliases a screen joins, inside tabs and sections', () => {
    const view = (path: string) => ({
      type: 'view',
      view: {
        type: 'table',
        columns: [{ title: 'Name', value: '{name}', format: 'text' as const }],
        join: { path, on: { name: 'container', image: 'image' }, as: 'update' },
      },
    }) as Block;
    const blocks = [
      { type: 'tabs', tabs: [{ id: 'containers', label: 'Containers', blocks: [view('datasets.updates')] }] },
      { type: 'section', title: 'S', defaultOpen: true, badges: [], blocks: [view('data.rows')] },
    ] as Block[];
    expect(joinedAliases(blocks)).toEqual(new Set(['updates']));
  });
});
