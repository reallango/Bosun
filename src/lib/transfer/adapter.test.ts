import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  chunkDeleteLines, decodeRelB64, deleteFileLine, encodeDeleteRel, parseDeleteResult, parseHashResult, parseTreeManifest,
} from './adapter';
import type { TransferFileRef, TransferManifest } from './types';

const fixtureDir = path.join(process.cwd(), 'test/widgets/files/transfer');

function fixture<T = unknown>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(fixtureDir, name), 'utf8')) as T;
}

function manifest(name: string, root = '/fallback'): TransferManifest {
  return parseTreeManifest(fixture(name), root);
}

describe('the File Manager transfer adapter parses the real script JSON', () => {
  it('decodes a mixed tree, its hostile names and its links without following them', () => {
    const m = manifest('tree.json');
    expect(m.root).toBe('/tmp/bosun-fixtures/tree');
    expect(m.kind).toBe('dir');
    expect(m.truncated).toBe(false);
    const by = Object.fromEntries(m.entries.map(e => [e.rel, e.kind]));
    expect(by).toMatchObject({
      'a.txt': 'file',
      'sub': 'dir',
      'sub/b.bin': 'file',
      'sub/deep': 'dir',
      'sub/deep/c.txt': 'file',
      'empty': 'dir',
      '$(touch PWNED)': 'file',
      'space name': 'file',
      'new\nline': 'file',
      'link': 'link',
      'fifo': 'other',
    });
    expect(by['escape']).toBeUndefined();
    const files = m.entries.filter(e => e.kind === 'file');
    expect(m.files).toBe(files.length);
    expect(m.bytes).toBe(files.reduce((sum, e) => sum + e.size, 0));
    for (const entry of m.entries) {
      expect(typeof entry.size).toBe('number');
      expect(Number.isFinite(entry.modified)).toBe(true);
    }
  });

  it('reports a single file, a link root and a special root as one entry at rel ""', () => {
    const file = manifest('tree-file.json');
    expect(file.kind).toBe('file');
    expect(file.entries).toEqual([expect.objectContaining({ rel: '', kind: 'file', size: 6 })]);
    const link = manifest('tree-link.json');
    expect(link.kind).toBe('dir');
    expect(link.entries).toEqual([expect.objectContaining({ rel: '', kind: 'link' })]);
  });

  it('carries the unreadable flag and the truncated flag the engine refuses on', () => {
    const locked = manifest('tree-unreadable.json');
    expect(locked.entries.find(e => e.rel === 'locked')?.unreadable).toBe(true);
    expect(manifest('tree-truncated.json').truncated).toBe(true);
  });

  it('falls back to rel and a plain root when a script does not use base64', () => {
    const m = parseTreeManifest({ root: '/srv/x', kind: 'dir', entries: [{ rel: 'a.txt', kind: 'file', size: 3, modified: 7 }], files: 1, bytes: 3 }, '/fallback');
    expect(m.root).toBe('/srv/x');
    expect(m.entries[0]).toEqual({ rel: 'a.txt', kind: 'file', size: 3, modified: 7 });
  });

  it('rejects a manifest that is not an object', () => {
    expect(() => parseTreeManifest(null, '/x')).toThrow(/returned no manifest/);
  });
});

describe('the File Manager transfer adapter parses a real hash result', () => {
  it('reads the size, SHA-256 and modified time of a small, empty and binary file', () => {
    const small = parseHashResult(fixture('hash.json'));
    expect(small).toMatchObject({ size: 6, sha256: '4c47b3e816fbe7d40cef9f665ba8f0be1ae68b5e8e7ed70f5b6bab7f70528e8f' });
    expect(Number.isFinite(small.modified)).toBe(true);
    expect(parseHashResult(fixture('hash-empty.json'))).toMatchObject({ size: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
    expect(parseHashResult(fixture('hash-binary.json')).size).toBe(5);
  });

  it('refuses a result without a real SHA-256', () => {
    expect(() => parseHashResult({ size: 1, sha256: 'nope', modified: 1 })).toThrow(/SHA-256/);
    expect(() => parseHashResult(null)).toThrow(/returned no hash/);
  });
});

describe('the File Manager transfer adapter parses a real verified delete', () => {
  it('decodes deleted, skipped and failed names from base64', () => {
    const result = parseDeleteResult(fixture('delete.json'));
    expect(result.deleted.sort()).toEqual([
      '$(touch PWNED)', 'a.txt', 'empty', 'new\nline', 'space name', 'sub', 'sub/b.txt', 'sub/deep', 'sub/deep/c.txt',
    ].sort());
    expect(result.skipped).toEqual(expect.arrayContaining([
      { rel: 'nonempty', reason: 'not empty' },
      { rel: '', reason: 'not empty' },
    ]));
    expect(result.failed).toEqual(expect.arrayContaining([
      { rel: 'link', reason: 'it is now a symbolic link' },
      { rel: 'fifo', reason: 'it is now a special file' },
      { rel: 'sub', reason: 'it is now a folder' },
      { rel: 'nonempty', reason: 'it is now a folder' },
    ]));
  });

  it('is idempotent: an already gone path is skipped, never failed', () => {
    const result = parseDeleteResult(fixture('delete-idempotent.json'));
    expect(result.deleted).toEqual([]);
    expect(result.skipped).toEqual(expect.arrayContaining([
      { rel: 'a.txt', reason: 'already gone' },
      { rel: 'sub', reason: 'already gone' },
      { rel: 'nonempty', reason: 'not empty' },
    ]));
    expect(result.failed.every(f => f.reason !== 'already gone')).toBe(true);
  });

  it('still accepts the old rel fields', () => {
    const result = parseDeleteResult({ deleted: [{ rel: 'a.txt' }], skipped: [{ rel: 'b', reason: 'not empty' }], failed: [{ rel: 'c', reason: 'x' }] });
    expect(result).toEqual({ deleted: ['a.txt'], skipped: [{ rel: 'b', reason: 'not empty' }], failed: [{ rel: 'c', reason: 'x' }] });
  });
});

describe('the File Manager transfer adapter encodes the delete parameter', () => {
  const ref = (rel: string, size: number, modified: number, sha256?: string): TransferFileRef => ({ rel, size, modified, sha256 });

  it('uses - for the base itself and base64 for every other name', () => {
    expect(encodeDeleteRel('')).toBe('-');
    expect(encodeDeleteRel('new\nline')).toBe(Buffer.from('new\nline').toString('base64'));
    expect(deleteFileLine(ref('a.txt', 6, 7))).toBe(`${Buffer.from('a.txt').toString('base64')}\t6\t7\t`);
    expect(deleteFileLine(ref('', 6, 7, 'a'.repeat(64)))).toBe(`-\t6\t7\t${'a'.repeat(64)}`);
  });

  it('keeps every batch under the text parameter limits', () => {
    const lines = Array.from({ length: 4500 }, (_, i) => deleteFileLine(ref(`file-${i}`, i, i)));
    const batches = chunkDeleteLines(lines);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) {
      expect(batch.split('\n').length).toBeLessThanOrEqual(2000);
      expect(Buffer.byteLength(batch, 'utf8')).toBeLessThanOrEqual(48 * 1024);
    }
    expect(batches.join('\n')).toBe(lines.join('\n'));
  });

  it('keeps one huge line in its own batch', () => {
    const huge = deleteFileLine(ref('x'.repeat(30000), 1, 1));
    const batches = chunkDeleteLines([huge, huge]);
    expect(batches).toHaveLength(2);
  });

  it('decodes what it encodes', () => {
    for (const rel of ['', 'a.txt', 'new\nline', 'é', 'space name', '$(touch PWNED)']) {
      const encoded = encodeDeleteRel(rel);
      expect(encoded === '-' ? '' : decodeRelB64(encoded)).toBe(rel);
    }
  });
});
