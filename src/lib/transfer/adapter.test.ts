import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  chunkDeleteLines, decodeRelB64, deleteFileLine, encodeDeleteRel, nativeBaseName, nativeDir, nativeDirName, nativeJoin,
  parseDeleteResult, parseHashResult, parseTreeManifest,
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

describe('the File Manager transfer adapter builds native paths for both families', () => {
  it('joins a /-separated rel onto a Windows destination as one C:\\ path', () => {
    expect(nativeJoin('C:\\Backups', 'sub/deep/a.txt', '\\')).toBe('C:\\Backups\\sub\\deep\\a.txt');
    expect(nativeJoin('C:\\Backups\\', 'sub/a.txt', '\\')).toBe('C:\\Backups\\sub\\a.txt');
    expect(nativeJoin('C:\\', 'a.txt', '\\')).toBe('C:\\a.txt');
    expect(nativeJoin('C:\\Backups', '', '\\')).toBe('C:\\Backups');
    // A destination typed with forward slashes (the manifest allows it) becomes one native string, never a C:/x\y path.
    expect(nativeJoin('C:/Backups', 'sub/a.txt', '\\')).toBe('C:\\Backups\\sub\\a.txt');
    expect(nativeJoin('C:/', 'a.txt', '\\')).toBe('C:\\a.txt');
  });

  it('leaves a POSIX destination alone, where a backslash is part of a name', () => {
    expect(nativeJoin('/dest', 'sub/a.txt', '/')).toBe('/dest/sub/a.txt');
    expect(nativeJoin('/', 'a.txt', '/')).toBe('/a.txt');
    expect(nativeJoin('/dest/', 'a.txt', '/')).toBe('/dest/a.txt');
    expect(nativeJoin('/dest', 'a\\b', '/')).toBe('/dest/a\\b');
    expect(nativeDir('/dest', '/')).toBe('/dest');
  });

  it('takes a Windows parent and leaf apart, including a drive root', () => {
    expect(nativeDirName('C:\\Backups\\folder\\a.txt', '\\')).toBe('C:\\Backups\\folder');
    expect(nativeDirName('C:/Backups/folder/a.txt', '\\')).toBe('C:\\Backups\\folder');
    expect(nativeDirName('C:\\a.txt', '\\')).toBe('C:\\');
    expect(nativeDirName('C:\\', '\\')).toBe('C:\\');
    expect(nativeDirName('C:\\Backups', '\\')).toBe('C:\\');
    expect(nativeBaseName('C:\\Backups\\folder')).toBe('folder');
    expect(nativeBaseName('C:\\Backups\\folder\\')).toBe('folder');
    expect(nativeBaseName('C:\\')).toBe('');
    expect(nativeBaseName('C:\\a.txt')).toBe('a.txt');
  });

  it('takes a POSIX parent and leaf apart', () => {
    expect(nativeDirName('/dest/folder/a.txt', '/')).toBe('/dest/folder');
    expect(nativeDirName('/a.txt', '/')).toBe('/');
    expect(nativeDirName('/', '/')).toBe('/');
    expect(nativeBaseName('/dest/folder')).toBe('folder');
    expect(nativeBaseName('/')).toBe('');
  });
});

describe('the Windows transfer scripts speak the same JSON as the POSIX ones', () => {
  it('decodes a Windows tree with /-separated rels, a junction and an unreadable folder', () => {
    const m = manifest('tree-windows.json');
    expect(m.root).toBe('C:\\Users\\bosun-user\\fm');
    expect(m.kind).toBe('dir');
    expect(m.truncated).toBe(false);
    const by = Object.fromEntries(m.entries.map(e => [e.rel, e.kind]));
    expect(by).toMatchObject({
      'docs': 'dir',
      'docs/deep': 'dir',
      'docs/deep/note.md': 'file',
      'docs/notes.txt': 'file',
      'empty': 'dir',
      'locked': 'dir',
      'report [1] $x.txt': 'file',
      'space name.txt': 'file',
      ' leading.txt': 'file',
      'ünïcode.txt': 'file',
      'docs-link': 'link',
    });
    // The rel is '/'-separated even on Windows; only the port's join() maps it to '\'.
    for (const entry of m.entries) expect(entry.rel).not.toContain('\\');
    expect(m.entries.find(e => e.rel === 'locked')?.unreadable).toBe(true);
    expect(m.files).toBe(6);
    expect(m.bytes).toBe(28);
    expect(nativeJoin(m.root, 'docs/deep/note.md', '\\')).toBe('C:\\Users\\bosun-user\\fm\\docs\\deep\\note.md');
  });

  it('reports a Windows junction root as one link entry at rel ""', () => {
    const m = manifest('tree-windows-link.json');
    expect(m.root).toBe('C:\\Users\\bosun-user\\fm\\docs-link');
    expect(m.entries).toEqual([expect.objectContaining({ rel: '', kind: 'link' })]);
  });

  it('reads a Windows hash result', () => {
    expect(parseHashResult(fixture('hash-windows.json'))).toMatchObject({
      size: 4096,
      sha256: 'ad7facb2586fc6e966c004d7d1d16b024f5805ff7cb47c7a85dabd8b48892ca7',
    });
  });

  it('decodes a Windows verified delete, including a read-only file and a link in the path', () => {
    const result = parseDeleteResult(fixture('delete-windows.json'));
    expect(result.deleted).toContain('docs/deep/note.md');
    expect(result.deleted).toContain(' leading.txt');
    expect(result.skipped).toContainEqual({ rel: 'readonly.txt', reason: 'read-only' });
    expect(result.failed).toContainEqual({ rel: 'locked/deep.txt', reason: 'a folder in the path is now a symbolic link' });
  });
});

describe('the tree contract every host must meet', () => {
  const treeFixtures = ['tree.json', 'tree-windows.json', 'tree-file.json', 'tree-link.json', 'tree-windows-link.json', 'tree-unreadable.json'];

  it('never lists the same item twice, on any host', () => {
    // The Windows tree used to emit a folder once from its parent's listing and again when it walked into it. The
    // engine then created the folder twice and the second mkdir failed, so no Windows folder transfer worked. The
    // engine refuses a duplicate listing now, but a listing must never contain one in the first place.
    for (const name of treeFixtures) {
      const rels = parseTreeManifest(fixture(name), '/fallback').entries.map(e => e.rel);
      expect(new Set(rels).size, `${name}: ${JSON.stringify(rels)}`).toBe(rels.length);
    }
    // The same holds once case is folded, because a Windows destination treats "Sub" and "sub" as one folder.
    for (const name of ['tree-windows.json', 'tree-windows-link.json']) {
      const rels = parseTreeManifest(fixture(name), '/fallback').entries.map(e => e.rel.toLowerCase());
      expect(new Set(rels).size, `${name}: ${JSON.stringify(rels)}`).toBe(rels.length);
    }
  });

  it('keeps every tree fixture to the shape the engine reads', () => {
    const KINDS = ['file', 'dir', 'link', 'other'];
    for (const name of treeFixtures) {
      const m = parseTreeManifest(fixture(name), '/fallback');
      expect(['dir', 'file'], name).toContain(m.kind);
      let files = 0;
      let bytes = 0;
      const seen = new Set<string>();
      for (const entry of m.entries) {
        const where = `${name} ${JSON.stringify(entry.rel)}`;
        expect(KINDS, where).toContain(entry.kind);
        // rel is always '/'-separated and relative, whatever the host: only the port's join() adds '\'.
        expect(entry.rel.startsWith('/'), where).toBe(false);
        expect(entry.rel, where).not.toContain('\\');
        expect(Number.isInteger(entry.size) && entry.size >= 0, where).toBe(true);
        expect(Number.isInteger(entry.modified) && entry.modified >= 0, where).toBe(true);
        expect(entry.kind === 'file' || entry.size === 0, `${where} size`).toBe(true);
        if (entry.kind === 'file') { files += 1; bytes += entry.size; }
        // Parents come before their children, so the engine can create the folders in the order it reads them.
        const cut = entry.rel.lastIndexOf('/');
        if (cut > 0) expect(seen.has(entry.rel.slice(0, cut)), `${where} parent`).toBe(true);
        seen.add(entry.rel);
      }
      // The totals the engine charges against its limits are the rows' own sums, never a separate count.
      expect(m.files, `${name} files`).toBe(files);
      expect(m.bytes, `${name} bytes`).toBe(bytes);
    }
  });
});

describe('the set_mtime result contract', () => {
  it('answers with the path and the moment it set, on both platforms', () => {
    // The engine only needs the action to succeed, but the JSON is the contract both scripts promise, so a change to
    // one of them has to show up here rather than on a live host.
    for (const name of ['set-mtime.json', 'set-mtime-windows.json']) {
      const body = fixture<Record<string, unknown>>(name);
      expect(Object.keys(body).sort(), name).toEqual(['modified', 'ok', 'path']);
      expect(body.ok, name).toBe(true);
      expect(typeof body.path, name).toBe('string');
      expect(Number.isInteger(body.modified), name).toBe(true);
    }
  });
});
