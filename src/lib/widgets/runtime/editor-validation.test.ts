import { describe, it, expect } from 'vitest';
import { columnProblem, editorProblems, fieldProblem, validateValue } from './editor-validation';
import type { EditorField } from './spec-v2';

describe('validateValue', () => {
  it('accepts what the Docker script accepts', () => {
    for (const v of ['512m', '2g', '1G', '1024', '64B']) expect(validateValue('memory', v), v).toBeNull();
    for (const v of ['1.5', '2', '0.25']) expect(validateValue('cpus', v)).toBeNull();
    for (const v of ['80', '1', '65535']) expect(validateValue('port', v)).toBeNull();
    for (const v of ['30s', '1m', '500ms', '2h']) expect(validateValue('duration', v)).toBeNull();
    expect(validateValue('number', '12')).toBeNull();
    expect(validateValue('number', '0')).toBeNull();
  });

  it('explains a bad value in plain words', () => {
    expect(validateValue('memory', 'lots')).toBe('Use a size such as 512m or 2g.');
    expect(validateValue('memory', '2gb')).toBe('Use a size such as 512m or 2g.');
    expect(validateValue('cpus', 'two')).toBe('Use a number such as 1.5.');
    expect(validateValue('port', '0')).toBe('Use a port number from 1 to 65535.');
    expect(validateValue('port', '70000')).toBe('Use a port number from 1 to 65535.');
    expect(validateValue('port', '8a')).toBe('Use a port number from 1 to 65535.');
    expect(validateValue('duration', '30')).toBe('Use a duration such as 30s or 1m.');
    expect(validateValue('number', 'x')).toBe('Use a whole number (up to 9 digits).');
  });

  it('takes only the digits the Docker script takes for a count (no sign, decimal or exponent)', () => {
    for (const v of ['-5', '1.5', '1e3', '+2', '1234567890']) expect(validateValue('number', v), v).toBe('Use a whole number (up to 9 digits).');
    expect(validateValue('number', '30')).toBeNull();
    expect(validateValue('number', '123456789')).toBeNull();
  });

  it('lets an empty value through (required handles that)', () => {
    for (const kind of ['memory', 'cpus', 'port', 'duration', 'number', 'yaml'] as const) expect(validateValue(kind, '  ')).toBeNull();
  });

  it('reports a YAML problem with its line', () => {
    expect(validateValue('yaml', 'services:\n  web:\n    image: nginx\n')).toBeNull();
    expect(validateValue('yaml', 'services:\n  web:\n   image: [\n')).toMatch(/^Line 4: /);
  });
});

describe('field problems', () => {
  const port: EditorField = {
    name: 'port', label: 'Published ports', input: 'rows',
    columns: [
      { name: 'host_port', label: 'Host port', input: 'number', validate: 'port' },
      { name: 'container_port', label: 'Container port', input: 'number', validate: 'port' },
    ],
    format: [{ col: 'host_port', suffix: ':' }, { col: 'container_port' }],
    parse: '^(?<host_port>[0-9]+):(?<container_port>[0-9]+)$',
  };

  it('names the row and the column of a bad cell', () => {
    const rows = [{ host_port: '8080', container_port: '80' }, { host_port: '99999', container_port: '80' }];
    expect(fieldProblem(port, { port: rows })).toBe('Row 2, Host port: Use a port number from 1 to 65535.');
    expect(columnProblem(port.columns![0], rows[0])).toBeNull();
  });

  it('checks a plain box and a text area, and skips the fields hidden by their condition', () => {
    const mem: EditorField = { name: 'memory', label: 'Memory', input: 'text', validate: 'memory' };
    const yaml: EditorField = { name: 'yaml', label: 'Compose', input: 'textarea', validate: 'yaml' };
    const gone: EditorField = { name: 'cpus', label: 'CPUs', input: 'text', validate: 'cpus', when: { field: 'values.source', equals: 'git' } };
    const fields = [mem, yaml, gone];
    expect(editorProblems(fields, { memory: '512m', yaml: '', cpus: 'x', source: 'editor' } as never)).toEqual([]);
    expect(editorProblems(fields, { memory: 'a lot', yaml: 'services:\n  a: [\n', cpus: 'x', source: 'editor' } as never).map(p => p.name))
      .toEqual(['memory', 'yaml']);
  });
});
