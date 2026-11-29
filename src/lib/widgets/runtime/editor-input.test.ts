import { describe, it, expect } from 'vitest';
import { hiddenPair, mergeEnvRows, nameFixes, nameFromImage, parseEnvText, publishedPorts, suggestValues } from './editor-input';
import { applyFill } from './layout';
import type { EditorField } from './spec-v2';

describe('nameFromImage', () => {
  it('takes the last part of the reference, without the tag or digest', () => {
    expect(nameFromImage('nginx:latest')).toBe('nginx');
    expect(nameFromImage('postgres')).toBe('postgres');
    expect(nameFromImage('docker.io/library/Postgres:16')).toBe('postgres');
    expect(nameFromImage('ghcr.io/owner/my-app:1.2.3')).toBe('my-app');
    expect(nameFromImage('registry:5000/team/app')).toBe('app');
    expect(nameFromImage('nginx@sha256:0123456789abcdef')).toBe('nginx');
  });

  it('makes something a container name can hold, and nothing for an empty image', () => {
    expect(nameFromImage('my_app:1')).toBe('my_app');
    expect(nameFromImage('../../etc/passwd')).toBe('passwd');
    expect(nameFromImage('Weird Name:1')).toBe('weird-name');
    expect(nameFromImage('')).toBe('');
    expect(nameFromImage('   ')).toBe('');
  });
});

describe('parseEnvText', () => {
  it('reads KEY=value lines and ignores comments, blank lines and export', () => {
    const text = [
      '# a comment',
      '',
      'POSTGRES_PASSWORD=secret value',
      'export PORT=5432',
      'QUOTED="a b"',
      "SINGLE='x y'",
      'broken line',
      '=no-key',
    ].join('\n');
    expect(parseEnvText(text)).toEqual(['POSTGRES_PASSWORD=secret value', 'PORT=5432', 'QUOTED=a b', 'SINGLE=x y']);
  });

  it('keeps an empty value and a value with an equals sign', () => {
    expect(parseEnvText('A=\nB=c=d')).toEqual(['A=', 'B=c=d']);
  });

  it('reads quotes and comments the way docker and dotenv do', () => {
    expect(parseEnvText('A="x y" # note')).toEqual(['A=x y']);
    expect(parseEnvText("B='a # b'")).toEqual(['B=a # b']);
    expect(parseEnvText('C=plain # note')).toEqual(['C=plain']);
    expect(parseEnvText('D=hash#not-a-comment')).toEqual(['D=hash#not-a-comment']);
    expect(parseEnvText('E="a \\"b\\" c" # note')).toEqual(['E=a "b" c']);
    expect(parseEnvText('F="unclosed')).toEqual(['F="unclosed']);
  });
});

describe('mergeEnvRows', () => {
  it('replaces a pasted key in place and adds the new ones at the end', () => {
    expect(mergeEnvRows(['A=1', 'B=2'], ['B=20', 'C=30'])).toEqual(['A=1', 'B=20', 'C=30']);
    expect(mergeEnvRows([], ['A=1'])).toEqual(['A=1']);
    expect(mergeEnvRows(['A=1'], [])).toEqual(['A=1']);
  });

  it('keeps the last value of a key repeated in one paste, new or existing', () => {
    expect(mergeEnvRows(['A=1'], ['A=2', 'A=3'])).toEqual(['A=3']);
    expect(mergeEnvRows([], ['B=1', 'B=2'])).toEqual(['B=2']);
    expect(mergeEnvRows(['A=1'], ['B=1', 'A=9', 'B=2'])).toEqual(['A=9', 'B=2']);
  });

  it('never wipes a sealed secret with an empty pasted value, but replaces it with a real one', () => {
    expect(mergeEnvRows(['TOKEN=bosun-sealed:abc', 'A=1'], ['TOKEN='])).toEqual(['TOKEN=bosun-sealed:abc', 'A=1']);
    expect(mergeEnvRows(['TOKEN=bosun-sealed:abc'], ['TOKEN=real'])).toEqual(['TOKEN=real']);
    expect(mergeEnvRows(['A=1'], ['A='])).toEqual(['A=']);
  });
});

describe('nameFixes', () => {
  const fields: EditorField[] = [
    { name: 'image', label: 'Image', input: 'text' },
    { name: 'name', label: 'Name', input: 'text', defaultFrom: { field: 'image', slug: true } },
  ];

  it('fills the name from the image until the name is touched', () => {
    expect(nameFixes(fields, { image: 'nginx:latest', name: '' }, new Set())).toEqual({ name: 'nginx' });
    expect(nameFixes(fields, { image: 'redis:7', name: 'nginx' }, new Set())).toEqual({ name: 'redis' });
    expect(nameFixes(fields, { image: 'nginx:latest', name: 'nginx' }, new Set())).toEqual({});
    expect(nameFixes(fields, { image: 'nginx:latest', name: '' }, new Set(['name']))).toEqual({});
  });

  it('keeps the name an imported docker run command brought', () => {
    const applied = applyFill(fields, { image: '', name: '' }, { name: 'web', image: 'nginx:alpine' }, {});
    expect(applied.filled).toEqual(['name', 'image']);
    expect(nameFixes(fields, applied.values, new Set(applied.filled))).toEqual({});
  });
});

describe('publishedPorts', () => {
  const list = [
    { name: 'web', ports: '0.0.0.0:8080->80/tcp, [::]:8080->80/tcp' },
    { name: 'db', ports: '5432/tcp' },
    { name: 'raw', ports: 9000 },
    { name: 'list', ports: ['127.0.0.1:7000-7002->7000-7002/udp'] },
    { name: 'other', ports: '' },
  ];

  it('finds the published host ports and who publishes them', () => {
    const used = publishedPorts(list);
    expect(used.get(8080)).toBe('web');
    expect(used.get(9000)).toBe('raw');
    expect(used.get(7000)).toBe('list');
    expect(used.get(7001)).toBe('list');
    expect(used.get(7002)).toBe('list');
    expect(used.has(7003)).toBe(false);
    expect(used.has(5432)).toBe(false); // an exposed port with no host side publishes nothing
    expect(used.has(0)).toBe(false);
  });

  it('reads another field when the manifest names one, and nothing for a missing list', () => {
    expect(publishedPorts([{ name: 'a', host: '8080' }], 'host').get(8080)).toBe('a');
    expect(publishedPorts(undefined).size).toBe(0);
    expect(publishedPorts({ nope: true }).size).toBe(0);
  });
});

describe('suggestions and hidden pairs', () => {
  const ctx = { datasets: { images: [{ ref: 'nginx:latest' }, { ref: 'redis:7' }, { ref: '' }] } };
  it('reads the values a datalist offers', () => {
    expect(suggestValues({ path: 'datasets.images', value: 'ref' }, ctx as never)).toEqual(['nginx:latest', 'redis:7']);
    expect(suggestValues(undefined, ctx as never)).toEqual([]);
    expect(suggestValues({ path: 'datasets.none', value: 'ref' }, ctx as never)).toEqual([]);
  });
  it('hides a secret name and a sealed value', () => {
    expect(hiddenPair('POSTGRES_PASSWORD', 'x')).toBe(true);
    expect(hiddenPair('API_KEY', 'x')).toBe(true);
    expect(hiddenPair('PORT', 'x')).toBe(false);
    expect(hiddenPair('PORT', 'bosun-sealed:abc')).toBe(true);
  });
});
