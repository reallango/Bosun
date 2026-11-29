import { describe, it, expect } from 'vitest';
import { editorTabBadges, editorTabGroups, elevatedFields, elevatedSet, fieldSet, fieldTab, visibleSubmits } from './editor-tabs';
import type { EditorField, EditorTab } from './spec-v2';

const tabs: EditorTab[] = [{ id: 'basics', label: 'Basics' }, { id: 'advanced', label: 'Advanced' }];
const fields: EditorField[] = [
  { name: 'name', label: 'Name', input: 'text', tab: 'basics', required: true },
  { name: 'image', label: 'Image', input: 'text', tab: 'basics' },
  { name: 'tty', label: 'TTY', input: 'checkbox', tab: 'advanced' },
  { name: 'cmd', label: 'Command', input: 'lines', tab: 'advanced' },
  { name: 'cap_add', label: 'Capabilities', input: 'lines', tab: 'advanced', elevated: true },
  { name: 'hint', label: 'Hint', input: 'heading' },
  { name: 'secret_box', label: 'Box', input: 'text', transient: true },
];

const values = { name: 'web', image: '', tty: true, cmd: [] as string[], cap_add: [] as string[], hint: '', secret_box: 'x' };

describe('editor tabs', () => {
  it('puts a field without a tab in the first one', () => {
    expect(fieldTab({ name: 'x', label: 'X', input: 'text' }, tabs)).toBe('basics');
    expect(fieldTab({ name: 'x', label: 'X', input: 'text', tab: 'advanced' }, tabs)).toBe('advanced');
    expect(fieldTab({ name: 'x', label: 'X', input: 'text', tab: 'gone' }, tabs)).toBe('basics');
  });

  it('groups the fields by tab and leaves out the ones hidden by their condition', () => {
    const hidden: EditorField = { name: 'repo', label: 'Repository', input: 'text', tab: 'basics', when: { field: 'values.name', equals: 'never' } };
    const groups = editorTabGroups([...fields, hidden], tabs, values as never);
    expect(groups.map(g => g.id)).toEqual(['basics', 'advanced']);
    // headings and transient boxes still render (the import box and its heading live in Basics)
    expect(groups[0].fields.map(f => f.name)).toEqual(['name', 'image', 'hint', 'secret_box']);
    expect(groups[1].fields.map(f => f.name)).toEqual(['tty', 'cmd', 'cap_add']);
  });

  it('counts the fields that are set: not a heading, not transient, and a checkbox only when on', () => {
    expect(fieldSet(fields[0], values as never)).toBe(true);
    expect(fieldSet(fields[1], values as never)).toBe(false);
    expect(fieldSet(fields[2], values as never)).toBe(true);
    expect(fieldSet(fields[5], values as never)).toBe(false);
    expect(fieldSet(fields[6], values as never)).toBe(false);
    expect(editorTabBadges(fields, tabs, values as never)).toEqual({ basics: 1, advanced: 1 });
  });

  it('counts nothing for an empty list or a blank text', () => {
    expect(editorTabBadges(fields, tabs, { ...values, name: '  ', tty: false } as never)).toEqual({ basics: 0, advanced: 0 });
  });

  it('finds the elevated fields that are set, and shows the danger submit only then', () => {
    expect(elevatedFields(fields, values as never)).toEqual([]);
    expect(elevatedSet(fields, values as never)).toBe(false);
    const withCap = { ...values, cap_add: ['NET_ADMIN'] };
    expect(elevatedFields(fields, withCap as never).map(f => f.name)).toEqual(['cap_add']);
    expect(elevatedSet(fields, withCap as never)).toBe(true);
    const submits = [
      { action: 'create', label: 'Create', style: 'primary' as const, params: {}, hideWhenElevated: true },
      { action: 'create_privileged', label: 'Create with elevated options', style: 'danger' as const, params: {}, onlyWhenElevated: true },
    ];
    expect(visibleSubmits(submits, false).map(s => s.action)).toEqual(['create']);
    expect(visibleSubmits(submits, true).map(s => s.action)).toEqual(['create_privileged']);
    expect(visibleSubmits([{ action: 'a', label: 'A', style: 'primary', params: {} }], false)).toHaveLength(1);
  });
});
