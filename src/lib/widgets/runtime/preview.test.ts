import { describe, it, expect } from 'vitest';
import { previewCommand, shellQuote } from './preview';
import type { EditorField, EditorPreview } from './spec-v2';

const fields: EditorField[] = [
  { name: 'name', label: 'Name', input: 'text' },
  { name: 'image', label: 'Image', input: 'text' },
  { name: 'restart', label: 'Restart', input: 'select', options: [{ value: 'no', label: 'Never' }, { value: 'unless-stopped', label: 'Unless stopped' }] },
  { name: 'port', label: 'Ports', input: 'rows', columns: [{ name: 'host_port', label: 'Host', input: 'number' }, { name: 'container_port', label: 'Container', input: 'number' }], format: [{ col: 'host_port', suffix: ':' }, { col: 'container_port' }], parse: '^(?<host_port>[0-9]+):(?<container_port>[0-9]+)$' },
  { name: 'env', label: 'Environment', input: 'pairs', mask: 'secret-names' },
  { name: 'tty', label: 'TTY', input: 'checkbox' },
  { name: 'entrypoint', label: 'Entrypoint', input: 'lines' },
  { name: 'cmd', label: 'Command', input: 'lines' },
  { name: 'memory', label: 'Memory', input: 'text', validate: 'memory' },
];

const preview: EditorPreview = {
  program: 'docker run -d',
  settings: { name: '--name', restart: '--restart', port: '--publish', env: '--env', memory: '--memory' },
  flags: { tty: '--tty' },
  entrypoint: 'entrypoint',
  image: 'image',
  args: ['image', 'cmd'],
};

describe('previewCommand', () => {
  it('writes the options in field order, then the image, the entrypoint arguments and the command', () => {
    const values = {
      name: 'web', image: 'nginx:latest', restart: 'unless-stopped', port: [{ host_port: '8080', container_port: '80' }],
      env: ['A=1'], tty: true, entrypoint: ['/bin/sh', '-c'], cmd: ['echo', 'hello world'],
    };
    expect(previewCommand(preview, fields, values as never)).toBe(
      "docker run -d --name=web --restart=unless-stopped --publish=8080:80 --env=A=1 --tty --entrypoint=/bin/sh nginx:latest -c echo 'hello world'",
    );
  });

  it('leaves out what is not set and quotes what a shell would split', () => {
    const values = { name: 'my web', image: 'nginx:latest', restart: '', port: [], env: [], tty: false, entrypoint: [], cmd: [] };
    expect(previewCommand(preview, fields, values as never)).toBe("docker run -d --name='my web' nginx:latest");
  });

  it('adds the unit the script adds to a bare memory number', () => {
    const base = { name: 'web', image: 'x', restart: '', port: [], env: [], tty: false, entrypoint: [], cmd: [] };
    expect(previewCommand(preview, fields, { ...base, memory: '512' } as never)).toBe('docker run -d --name=web --memory=512m x');
    expect(previewCommand(preview, fields, { ...base, memory: '2g' } as never)).toBe('docker run -d --name=web --memory=2g x');
  });
  it('never writes a secret or a sealed value', () => {
    const values = { name: 'web', image: 'x', restart: '', port: [], env: ['PASSWORD=hunter2', 'PORT=8080', 'TOKEN=bosun-sealed:abc'], tty: false, entrypoint: [], cmd: [] };
    const command = previewCommand(preview, fields, values as never);
    expect(command).not.toContain('hunter2');
    expect(command).not.toContain('bosun-sealed');
    expect(command).toMatch(/--env='?PASSWORD=••••'?/);
    expect(command).toContain('--env=PORT=8080');
    expect(command).toMatch(/--env='?TOKEN=••••'?/);
  });

  it('needs no entrypoint and no command', () => {
    const only: EditorPreview = { program: 'docker create', settings: { name: '--name' }, image: 'image', args: ['image'] };
    expect(previewCommand(only, fields, { name: 'a', image: 'b', restart: '', port: [], env: [], tty: false, entrypoint: [], cmd: [] } as never)).toBe('docker create --name=a b');
  });
});

describe('shellQuote', () => {
  it('quotes only when needed', () => {
    expect(shellQuote('a-b_c:1')).toBe('a-b_c:1');
    expect(shellQuote('')).toBe("''");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});
