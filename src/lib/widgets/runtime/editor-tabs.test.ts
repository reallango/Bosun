import { describe, it, expect } from 'vitest';
import { editorTabBadges, editorTabGroups, elevatedFields, elevatedSet, fieldElevated, fieldSet, fieldTab, riskyHostPath, visibleSubmits } from './editor-tabs';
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

  it('finds the elevated fields that are set', () => {
    expect(elevatedFields(fields, values as never)).toEqual([]);
    expect(elevatedSet(fields, values as never)).toBe(false);
    const withCap = { ...values, cap_add: ['NET_ADMIN'] };
    expect(elevatedFields(fields, withCap as never).map(f => f.name)).toEqual(['cap_add']);
    expect(elevatedSet(fields, withCap as never)).toBe(true);
  });

  it('always keeps the plain submit, and adds the danger one only while an elevated option is set', () => {
    const submits = [
      { action: 'create', label: 'Create', style: 'primary' as const, params: {} },
      { action: 'create_privileged', label: 'Create with elevated options', style: 'danger' as const, params: {}, onlyWhenElevated: true },
    ];
    expect(visibleSubmits(submits, false).map(s => s.action)).toEqual(['create']);
    expect(visibleSubmits(submits, true).map(s => s.action)).toEqual(['create', 'create_privileged']);
    expect(visibleSubmits([{ action: 'a', label: 'A', style: 'primary', params: {} }], false)).toHaveLength(1);
  });
});

describe('the elevated guess follows the scripts', () => {
  const rules: EditorField[] = [
    { name: 'network', label: 'Network', input: 'select', elevated: { values: ['host'] } },
    { name: 'cap_add', label: 'Capabilities', input: 'lines', elevated: { except: ['NET_BIND_SERVICE', 'CHOWN'] } },
    { name: 'security_opt', label: 'Security', input: 'lines', elevated: { except: ['seccomp=default', 'no-new-privileges:true'] } },
    {
      name: 'volume', label: 'Volumes', input: 'rows', elevated: { pathColumn: 'source', paths: ['/etc', '/run', '/var/run'], homes: '/home' },
      columns: [{ name: 'source', label: 'Source', input: 'text' }, { name: 'target', label: 'Target', input: 'text' }],
    },
  ];
  const elevatedNames = (values: Record<string, unknown>) => elevatedFields(rules, values as never).map(f => f.name);

  it('counts a host network, but not a bridge', () => {
    expect(elevatedNames({ network: 'host' })).toEqual(['network']);
    expect(elevatedNames({ network: 'bridge' })).toEqual([]);
  });

  it('counts a capability outside Docker default set, not one inside it', () => {
    expect(elevatedNames({ cap_add: ['NET_BIND_SERVICE'] })).toEqual([]);
    expect(elevatedNames({ cap_add: ['cap_net_bind_service'] })).toEqual([]);
    expect(elevatedNames({ cap_add: ['NET_ADMIN'] })).toEqual(['cap_add']);
    expect(elevatedNames({ cap_add: ['CHOWN', 'ALL'] })).toEqual(['cap_add']);
  });

  it('counts a security option that weakens isolation, not a safe one', () => {
    expect(elevatedNames({ security_opt: ['seccomp=default'] })).toEqual([]);
    expect(elevatedNames({ security_opt: ['no-new-privileges:true'] })).toEqual([]);
    expect(elevatedNames({ security_opt: ['seccomp=unconfined'] })).toEqual(['security_opt']);
    expect(elevatedNames({ security_opt: ['no-new-privileges:false'] })).toEqual(['security_opt']);
    expect(elevatedNames({ security_opt: ['apparmor=custom-profile'] })).toEqual(['security_opt']);
  });

  it('counts a group that gives host access, in a line field or a comma-separated text', () => {
    const groupRules: EditorField[] = [
      { name: 'group_add', label: 'Groups', input: 'lines', elevated: { any: ['0', 'root', 'docker', 'sudo', 'wheel', 'adm', 'disk'] } },
      { name: 'identity_groups', label: 'Extra groups', input: 'text', elevated: { any: ['0'] } },
    ];
    const names = (v: Record<string, unknown>) => elevatedFields(groupRules, v as never).map(f => f.name);
    expect(names({ group_add: ['44'] })).toEqual([]);
    expect(names({ group_add: ['Docker'] })).toEqual(['group_add']);
    expect(names({ group_add: ['0'] })).toEqual(['group_add']);
    expect(names({ identity_groups: '44,1000' })).toEqual([]);
    expect(names({ identity_groups: '44,0' })).toEqual(['identity_groups']);
  });

  it('counts a folder volume of a sensitive host path, not a plain project folder', () => {
    const row = (source: string) => ({ source, target: '/data' });
    expect(elevatedNames({ volume: [row('/var/run/docker.sock')] })).toEqual(['volume']);
    expect(elevatedNames({ volume: [row('/etc')] })).toEqual(['volume']);
    expect(elevatedNames({ volume: [row('/etc/nginx/../nginx')] })).toEqual(['volume']);
    expect(elevatedNames({ volume: [row('/var')] })).toEqual(['volume']);
    expect(elevatedNames({ volume: [row('/')] })).toEqual(['volume']);
    expect(elevatedNames({ volume: [row('/home/ana')] })).toEqual(['volume']);
    expect(elevatedNames({ volume: [row('/home/ana/.ssh')] })).toEqual(['volume']);
    expect(elevatedNames({ volume: [row('/srv/data')] })).toEqual([]);
    expect(elevatedNames({ volume: [row('/home/ana/projects')] })).toEqual([]);
    expect(elevatedNames({ volume: [row('my-volume')] })).toEqual([]);
  });

  it('ignores a field hidden by its condition', () => {
    const hidden: EditorField = { name: 'network', label: 'Network', input: 'select', elevated: { values: ['host'] }, when: { field: 'values.x', equals: 'y' } };
    expect(fieldElevated(hidden, { network: 'host', x: 'n' } as never)).toBe(false);
    expect(fieldElevated(hidden, { network: 'host', x: 'y' } as never)).toBe(true);
  });

  it('resolves a host path the way the scripts do', () => {
    expect(riskyHostPath('/', [])).toBe(true);
    expect(riskyHostPath('/etc/nginx', ['/etc'])).toBe(true);
    expect(riskyHostPath('/var', ['/var/run'])).toBe(true);
    expect(riskyHostPath('/srv/docker.sock', [])).toBe(true);
    expect(riskyHostPath('/srv/data', ['/etc'])).toBe(false);
  });
});
