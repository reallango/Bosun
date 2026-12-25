import { afterAll, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DEFAULT_TRANSFER_LIMITS } from './types';

vi.mock('@/lib/widgets/runtime/execute', async () => (await import('../../../test/widgets/files/transfer/local-runtime')).executeMock());
vi.mock('@/lib/widgets/runtime/stream', async () => (await import('../../../test/widgets/files/transfer/local-runtime')).streamMock());
vi.mock('@/lib/ssh/stream', async () => {
  const local = await import('../../../test/widgets/files/transfer/local-runtime');
  return { openStreamSession: local.openLocalStreamSession };
});
vi.mock('./limits', async () => ({ loadTransferLimits: async () => ({ ...DEFAULT_TRANSFER_LIMITS }) }));

import { createFilesTransferPort } from './adapter';
import { runTransferEngine } from './engine';
import { clearCorruptUpload, clearSourceMutation, corruptNextUpload, mutateSourceBeforeDelete, restoreFilesSpec, useLegacyFilesSpec } from '../../../test/widgets/files/transfer/local-runtime';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-transfer-e2e-'));
const sourceRoot = path.join(tmp, 'source');
const folder = path.join(sourceRoot, 'folder');

afterAll(() => {
  clearCorruptUpload();
  clearSourceMutation();
  restoreFilesSpec();
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Snap { rel: string; kind: 'file' | 'dir' | 'link' | 'other'; size?: number; sha?: string; target?: string }

function snapshot(root: string): Snap[] {
  const out: Snap[] = [];
  const walk = (dir: string, rel: string) => {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) {
      out.push({ rel, kind: 'link', target: fs.readlinkSync(dir) });
    } else if (st.isDirectory()) {
      if (rel) out.push({ rel, kind: 'dir' });
      for (const name of fs.readdirSync(dir).sort()) walk(path.join(dir, name), rel ? `${rel}/${name}` : name);
    } else if (st.isFile()) {
      const data = fs.readFileSync(dir);
      out.push({ rel, kind: 'file', size: st.size, sha: crypto.createHash('sha256').update(data).digest('hex') });
    } else {
      out.push({ rel, kind: 'other' });
    }
  };
  walk(root, '');
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function makeSource(): void {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(folder, 'sub', 'b.bin'), Buffer.from([0, 1, 2, 255, 254]));
  fs.writeFileSync(path.join(folder, 'new\nline'), 'hostile\n');
  fs.writeFileSync(path.join(folder, '$(touch PWNED)'), 'hostile2\n');
  fs.symlinkSync('a.txt', path.join(folder, 'link'));
}

async function transfer(mode: 'copy' | 'move', destinationDir: string) {
  const source = await createFilesTransferPort('src');
  const destination = await createFilesTransferPort('dst');
  return runTransferEngine({
    jobId: crypto.randomUUID(),
    request: {
      from: { serverId: 'src', path: folder, jail: tmp },
      to: { serverId: 'dst', dir: destinationDir, jail: tmp },
      mode,
      conflict: 'skip',
    },
    source,
    destination,
    limits: DEFAULT_TRANSFER_LIMITS,
  });
}

function destinationBytes(destinationDir: string, expected: Snap[]): void {
  const dest = path.join(destinationDir, 'folder');
  for (const entry of expected.filter(e => e.kind === 'file')) {
    const data = fs.readFileSync(path.join(dest, entry.rel));
    expect(crypto.createHash('sha256').update(data).digest('hex'), entry.rel).toBe(entry.sha);
  }
  expect(() => fs.lstatSync(path.join(dest, 'link'))).toThrow();
  expect(fs.existsSync(path.join(destinationDir, 'PWNED'))).toBe(false);
}

describe('the real transfer adapter and engine over local File Manager scripts', () => {
  it('copies a folder with a link and hostile names byte for byte, and leaves the source alone', async () => {
    makeSource();
    const before = snapshot(folder);
    const dst = path.join(tmp, 'dst-copy');
    fs.mkdirSync(dst, { recursive: true });

    const outcome = await transfer('copy', dst);

    expect(outcome.status, outcome.message).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.copied).toBe(4);
    expect(outcome.result.skipped).toContainEqual(expect.objectContaining({ rel: 'link', reason: expect.stringMatching(/symbolic link/) }));
    expect(snapshot(folder)).toEqual(before);
    destinationBytes(dst, before);
  });

  it('refuses a move when a destination byte changes after upload, and keeps the whole source', async () => {
    makeSource();
    const before = snapshot(folder);
    const dst = path.join(tmp, 'dst-corrupt');
    fs.mkdirSync(dst, { recursive: true });

    corruptNextUpload();
    const outcome = await transfer('move', dst);

    expect(outcome.status).toBe('failed');
    expect(outcome.result.verified).toBe(false);
    expect(outcome.result.sourceKept).toBe(true);
    expect(snapshot(folder)).toEqual(before);
    expect(fs.existsSync(path.join(dst, 'folder'))).toBe(false);
  });

  it('does not delete a source file whose content changed after verification, even with the same size and mtime', async () => {
    makeSource();
    const dst = path.join(tmp, 'dst-source-change');
    fs.mkdirSync(dst, { recursive: true });
    const original = fs.readFileSync(path.join(folder, 'a.txt'));
    mutateSourceBeforeDelete(path.join(folder, 'a.txt'), Buffer.from('omega\n'));

    const outcome = await transfer('move', dst);

    expect(outcome.status, outcome.message).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.deleteSkipped).toContainEqual({ rel: 'a.txt', reason: 'changed since the copy' });
    expect(fs.readFileSync(path.join(folder, 'a.txt'))).toEqual(Buffer.from('omega\n'));
    expect(fs.readFileSync(path.join(dst, 'folder', 'a.txt'))).toEqual(original);
    expect(fs.existsSync(path.join(folder, 'sub'))).toBe(false);
    expect(fs.lstatSync(path.join(folder, 'link')).isSymbolicLink()).toBe(true);
  });

  it('moves the verified files, keeps the link and the folder that holds it', async () => {
    makeSource();
    const dst = path.join(tmp, 'dst-move');
    fs.mkdirSync(dst, { recursive: true });

    const before = snapshot(folder);
    const outcome = await transfer('move', dst);

    expect(outcome.status, outcome.message).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.moved).toBe(4);
    expect(outcome.result.deleteSkipped).toContainEqual({ rel: '', reason: 'not empty' });
    destinationBytes(dst, before);
    expect(fs.existsSync(folder)).toBe(true);
    expect(fs.lstatSync(path.join(folder, 'link')).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(folder, 'link'))).toBe('a.txt');
    for (const rel of ['a.txt', 'sub', 'new\nline', '$(touch PWNED)']) {
      expect(fs.existsSync(path.join(folder, rel)), rel).toBe(false);
    }
    expect(fs.existsSync(path.join(tmp, 'PWNED'))).toBe(false);
  });

  it('fails with the script message when the source is outside the allowed folder', async () => {
    // The live failure: the tree dataset answered {"error":"... is outside the allowed folder"} with HTTP 200, the
    // adapter read it as an empty manifest, and the job reported "Copied and verified 0 files (0 bytes)".
    makeSource();
    const dst = path.join(tmp, 'dst-outside');
    fs.mkdirSync(dst, { recursive: true });
    const source = await createFilesTransferPort('src');
    const destination = await createFilesTransferPort('dst');
    const outside = path.join(tmp, 'not-in-the-jail');
    fs.mkdirSync(outside, { recursive: true });
    const outcome = await runTransferEngine({
      jobId: crypto.randomUUID(),
      request: {
        from: { serverId: 'src', path: outside, jail: folder },
        to: { serverId: 'dst', dir: dst, jail: tmp },
        mode: 'copy',
        conflict: 'skip',
      },
      source,
      destination,
      limits: DEFAULT_TRANSFER_LIMITS,
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('is outside the allowed folder');
    expect(outcome.message).not.toContain('0 files');
    expect(outcome.result.copied).toBe(0);
    expect(fs.readdirSync(dst)).toEqual([]);
  });

  it('copies a folder that really is empty, so emptiness is never mistaken for a failure', async () => {
    const empty = path.join(tmp, 'empty-source');
    fs.rmSync(empty, { recursive: true, force: true });
    fs.mkdirSync(empty);
    const dst = path.join(tmp, 'dst-empty');
    fs.rmSync(dst, { recursive: true, force: true });
    fs.mkdirSync(dst, { recursive: true });
    const source = await createFilesTransferPort('src');
    const destination = await createFilesTransferPort('dst');
    const outcome = await runTransferEngine({
      jobId: crypto.randomUUID(),
      request: {
        from: { serverId: 'src', path: empty, jail: tmp },
        to: { serverId: 'dst', dir: dst, jail: tmp },
        mode: 'copy',
        conflict: 'skip',
      },
      source,
      destination,
      limits: DEFAULT_TRANSFER_LIMITS,
    });
    expect(outcome.status, outcome.message).toBe('done');
    expect(outcome.result.filesTotal).toBe(0);
    expect(fs.statSync(path.join(dst, 'empty-source')).isDirectory()).toBe(true);
  });

  it('replaces an existing single file only after the copy verified, and keeps the replaced mode', async () => {
    const srcDir = path.join(tmp, 'single-src');
    const dstDir = path.join(tmp, 'single-dst');
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(dstDir, { recursive: true, force: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(dstDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'a.txt'), 'new bytes\n');
    const target = path.join(dstDir, 'a.txt');
    fs.writeFileSync(target, 'original\n');
    fs.chmodSync(target, 0o640);

    const outcome = await runTransferEngine({
      jobId: crypto.randomUUID(),
      request: { from: { serverId: 'src', path: path.join(srcDir, 'a.txt'), jail: tmp }, to: { serverId: 'dst', dir: dstDir, jail: tmp }, mode: 'copy', conflict: 'overwrite' },
      source: await createFilesTransferPort('src'),
      destination: await createFilesTransferPort('dst'),
      limits: DEFAULT_TRANSFER_LIMITS,
    });

    expect(outcome.status, outcome.message).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('new bytes\n');
    expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(dstDir)).toEqual(['a.txt']);
  });

  it('refuses an overwrite up front when the installed File Manager is 1.6.2, and still skips and renames', async () => {
    const srcDir = path.join(tmp, 'legacy-src');
    const dstDir = path.join(tmp, 'legacy-dst');
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(dstDir, { recursive: true, force: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(dstDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'a.txt'), 'new bytes\n');
    const target = path.join(dstDir, 'a.txt');
    fs.writeFileSync(target, 'original\n');

    const transfer = async (conflict: 'overwrite' | 'skip' | 'rename') => runTransferEngine({
      jobId: crypto.randomUUID(),
      request: { from: { serverId: 'src', path: path.join(srcDir, 'a.txt'), jail: tmp }, to: { serverId: 'dst', dir: dstDir, jail: tmp }, mode: 'copy', conflict },
      source: await createFilesTransferPort('src'),
      destination: await createFilesTransferPort('dst'),
      limits: DEFAULT_TRANSFER_LIMITS,
    });

    useLegacyFilesSpec();
    try {
      const refused = await transfer('overwrite');
      expect(refused.status).toBe('failed');
      expect(refused.code).toBe('PACKAGE_OUTDATED');
      expect(refused.message).toContain('1.6.5');
      expect(refused.message).toContain('Packages page');
      expect(fs.readFileSync(target, 'utf8')).toBe('original\n');
      expect(fs.readdirSync(dstDir)).toEqual(['a.txt']);

      const skipped = await transfer('skip');
      expect(skipped.status, skipped.message).toBe('done');
      expect(skipped.result.skipped.length).toBe(1);

      const renamed = await transfer('rename');
      expect(renamed.status, renamed.message).toBe('done');
      expect(renamed.result.verified).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe('original\n');
      expect(fs.readFileSync(path.join(dstDir, 'a (1).txt'), 'utf8')).toBe('new bytes\n');
    } finally {
      restoreFilesSpec();
    }
  });

  it('keeps the only copy when a move overwrites one file through two server entries on shared storage', async () => {
    const shared = path.join(tmp, 'shared');
    fs.rmSync(shared, { recursive: true, force: true });
    fs.mkdirSync(shared, { recursive: true });
    const only = path.join(shared, 'a.txt');
    fs.writeFileSync(only, 'same bytes\n');

    const outcome = await runTransferEngine({
      jobId: crypto.randomUUID(),
      // "src" and "dst" are two server entries that reach the same local folder, as two entries may reach one share.
      request: { from: { serverId: 'src', path: only, jail: tmp }, to: { serverId: 'dst', dir: shared, jail: tmp }, mode: 'move', conflict: 'overwrite' },
      source: await createFilesTransferPort('src'),
      destination: await createFilesTransferPort('dst'),
      limits: DEFAULT_TRANSFER_LIMITS,
    });

    expect(outcome.status, outcome.message).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.moved).toBe(0);
    expect(fs.readFileSync(only, 'utf8')).toBe('same bytes\n');
    expect(fs.readdirSync(shared)).toEqual(['a.txt']);
  });
});
