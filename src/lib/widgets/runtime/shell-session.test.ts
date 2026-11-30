import { describe, it, expect } from 'vitest';
import { pickShellRef, readRememberedShell, rememberShell, shellChoices, shellLastKey, shellSessionId, type ShellBlockSpec, readShellTarget, withShellTarget, shellOwnership } from './shell-session';

const spec = (over: Partial<ShellBlockSpec> = {}): ShellBlockSpec => ({ ref: 'name', session: 'docker-shell', ...over });

const rows = [
  { name: 'web', image: 'nginx:1', state: 'running', status: 'Up 2 hours' },
  { name: 'db', image: 'postgres:16', state: 'running', status: 'Up 2 hours' },
  { name: 'old', image: 'busybox', state: 'exited', status: 'Exited (0)' },
  { name: 'web', image: 'nginx:1', state: 'running', status: 'Up 2 hours' },
  { name: 42, image: 'bad', state: 'running' },
  null,
];

describe('shellSessionId', () => {
  it('is one deterministic id per server and target', () => {
    expect(shellSessionId('docker-shell', 'srv-1', 'web')).toBe('docker-shell:srv-1:web');
    expect(shellSessionId('docker-shell', 'srv-1', 'web')).toBe(shellSessionId('docker-shell', 'srv-1', 'web'));
    expect(shellSessionId('docker-shell', 'srv-2', 'web')).not.toBe(shellSessionId('docker-shell', 'srv-1', 'web'));
    expect(shellSessionId('docker-shell', 'srv-1', 'db')).not.toBe(shellSessionId('docker-shell', 'srv-1', 'web'));
  });
});

describe('shellChoices', () => {
  it('reads the target from the action’s ref field and keeps each once', () => {
    expect(shellChoices(rows, spec())).toEqual([
      { ref: 'web', label: 'web' },
      { ref: 'db', label: 'db' },
      { ref: 'old', label: 'old' },
    ]);
  });

  it('keeps only the rows that match `only`', () => {
    expect(shellChoices(rows, spec({ only: { field: 'state', equals: 'running' } })).map(c => c.ref)).toEqual(['web', 'db']);
  });

  it('fills the label and the detail from the row', () => {
    expect(shellChoices(rows.slice(0, 2), spec({ label: '{name} ({image})', detail: '{status}' }))).toEqual([
      { ref: 'web', label: 'web (nginx:1)', detail: 'Up 2 hours' },
      { ref: 'db', label: 'db (postgres:16)', detail: 'Up 2 hours' },
    ]);
  });

  it('offers only the targets the action\'s refPattern accepts (the same check the server makes)', () => {
    const pattern = '^[a-z][a-z0-9-]{0,10}$';
    const odd = [...rows, { name: 'Bad Name; id', state: 'running' }, { name: 'a'.repeat(12), state: 'running' }];
    expect(shellChoices(odd, spec({ refPattern: pattern })).map(c => c.ref)).toEqual(['web', 'db', 'old']);
    expect(shellChoices(rows.slice(0, 2), spec({ refPattern: '^db$' })).map(c => c.ref)).toEqual(['db']);
  });

  it('ignores data that is not a list, rows without a target, and a ref field that is not a name', () => {
    expect(shellChoices(undefined, spec())).toEqual([]);
    expect(shellChoices({ name: 'web' }, spec())).toEqual([]);
    expect(shellChoices(rows, spec({ ref: 'missing' }))).toEqual([]);
  });
});

describe('pickShellRef', () => {
  const choices = [{ ref: 'web', label: 'web' }, { ref: 'db', label: 'db' }];
  it('reopens the remembered target when it is still there, else the first', () => {
    expect(pickShellRef(choices, 'db')).toBe('db');
    expect(pickShellRef(choices, 'gone')).toBe('web');
    expect(pickShellRef(choices, null)).toBe('web');
    expect(pickShellRef([], 'db')).toBeNull();
  });
});

describe('remembered target', () => {
  const memory = () => {
    const map = new Map<string, string>();
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); } };
  };

  it('keys the memory by package session prefix and server', () => {
    expect(shellLastKey('docker-shell', 'srv-1')).toBe('bosun-shell-last:docker-shell:srv-1');
  });

  it('reads and writes through the storage it is given', () => {
    const s = memory();
    rememberShell(shellLastKey('docker-shell', 'srv-1'), 'db', s);
    expect(readRememberedShell(shellLastKey('docker-shell', 'srv-1'), s)).toBe('db');
    expect(readRememberedShell(shellLastKey('docker-shell', 'srv-2'), s)).toBeNull();
  });

  it('never throws when storage refuses', () => {
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(() => rememberShell('k', 'v', broken)).not.toThrow();
    expect(readRememberedShell('k', broken)).toBeNull();
    expect(readRememberedShell('k', null)).toBeNull();
    expect(() => rememberShell('k', 'v', null)).not.toThrow();
  });
});

describe('shell target config', () => {
  it('reads a saved target and ignores malformed configs', () => {
    expect(readShellTarget({ shell_container: 'web', look: 'shell' })).toBe('web');
    expect(readShellTarget({ shell_container: '' })).toBeNull();
    expect(readShellTarget({ shell_container: 3 })).toBeNull();
    expect(readShellTarget({ look: 'shell' })).toBeNull();
    expect(readShellTarget(null)).toBeNull();
    expect(readShellTarget(['web'])).toBeNull();
  });

  it('keeps the other config keys when it saves a target', () => {
    expect(withShellTarget({ look: 'shell', other: 1 }, 'db')).toEqual({ look: 'shell', other: 1, shell_container: 'db' });
    expect(withShellTarget(undefined, 'web')).toEqual({ shell_container: 'web' });
    expect(withShellTarget('bad', 'web')).toEqual({ shell_container: 'web' });
  });
});

describe('shell ownership', () => {
  it('lets a view attach when the session is not live or has no owner', () => {
    expect(shellOwnership(null, 'view-a', true)).toBe('free');
    expect(shellOwnership('view-a', 'view-a', false)).toBe('free');
    expect(shellOwnership(undefined, 'view-a', true)).toBe('free');
  });

  it('reports this view as the owner and another view as a take-over', () => {
    expect(shellOwnership('view-a', 'view-a', true)).toBe('mine');
    expect(shellOwnership('view-b', 'view-a', true)).toBe('other');
  });
});
