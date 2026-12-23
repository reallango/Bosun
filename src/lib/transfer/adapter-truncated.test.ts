import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DEFAULT_TRANSFER_LIMITS } from './types';
import type { TransferManifest, TransferPort, TransferResult } from './types';
import { MemoryTransferStore, transferRecord } from './testing/fake-store';

vi.mock('@/lib/widgets/runtime/execute', async () => (await import('../../../test/widgets/files/transfer/truncated-runtime')).executeMock());
vi.mock('@/lib/widgets/runtime/stream', async () => (await import('../../../test/widgets/files/transfer/truncated-runtime')).streamMock());
vi.mock('@/lib/ssh/stream', async () => {
  const local = await import('../../../test/widgets/files/transfer/truncated-runtime');
  return { openStreamSession: local.openLocalStreamSession };
});
vi.mock('./limits', async () => ({ loadTransferLimits: async () => ({ ...DEFAULT_TRANSFER_LIMITS }) }));

import { createFilesTransferPort, TransferPortError } from './adapter';
import { deleteTransferSource } from './runner';
import { SAME_FILE_REASON } from './same-storage';
import { clearTruncatedRuntime, setHashError, setTruncatedListDir } from '../../../test/widgets/files/transfer/truncated-runtime';

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-truncated-'));
  dirs.push(dir);
  return dir;
}

const markerFiles = (dir: string): string[] => fs.readdirSync(dir).filter(name => name.includes('.bosun-same-storage-'));

afterEach(() => {
  clearTruncatedRuntime();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function ports() {
  return {
    source: await createFilesTransferPort('src'),
    destination: await createFilesTransferPort('dst'),
  };
}

function deps(store: MemoryTransferStore, source: TransferPort, destination: TransferPort) {
  return {
    store,
    createPort: async (serverId: string) => (serverId === 'src' ? source : destination),
    audit: async () => undefined,
    loadLimits: async () => ({ ...DEFAULT_TRANSFER_LIMITS }),
    now: () => Date.now(),
    progressMs: 0,
  };
}

describe('the real adapter with a truncated listing', () => {
  it('never calls a name absent when the listing is truncated, and resolves the exact path', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'file.txt');
    const folder = path.join(dir, 'folder');
    const link = path.join(dir, 'link');
    fs.writeFileSync(file, 'abc');
    fs.mkdirSync(folder);
    fs.symlinkSync('file.txt', link);
    setTruncatedListDir(dir);

    const port = await createFilesTransferPort('src');
    expect(await port.stat(file, dir)).toMatchObject({ kind: 'file', size: 3 });
    expect(await port.stat(folder, dir)).toMatchObject({ kind: 'dir' });
    expect(await port.stat(link, dir)).toMatchObject({ kind: 'link' });
    expect(await port.stat(path.join(dir, 'absent.txt'), dir)).toBeNull();

    setHashError(path.join(dir, 'denied'), 'permission denied');
    await expect(port.stat(path.join(dir, 'denied'), dir)).rejects.toBeInstanceOf(TransferPortError);
    setHashError(path.join(dir, 'outside'), '/x is outside the allowed folder');
    await expect(port.stat(path.join(dir, 'outside'), dir)).rejects.toBeInstanceOf(TransferPortError);
  });

  for (const mode of ['copy', 'move'] as const) {
    it(`keeps the source of a ${mode} onto itself when the truncated listing omits the probe marker`, async () => {
      const root = tempDir();
      const dir = path.join(root, 's');
      const file = path.join(dir, 'b.txt');
      fs.mkdirSync(dir);
      fs.writeFileSync(file, 'payload');
      setTruncatedListDir(dir, { keepItems: true });
      const { source, destination } = await ports();

      const modified = Math.floor(fs.statSync(file).mtimeMs / 1000);
      const sha256 = createHash('sha256').update('payload').digest('hex');
      const manifest: TransferManifest = {
        root: file, kind: 'file',
        entries: [{ rel: '', kind: 'file', size: 7, modified }],
        files: 1, bytes: 7, truncated: false,
      };
      const result: TransferResult = {
        verified: true, copied: 1, moved: 0, deleted: [], verifiedRels: [''], verifiedHashes: { '': sha256 },
        skipped: [], failed: [], sourceKept: true, sourceRoot: file, destinationRoot: file, bytesCopied: 7,
        filesTotal: 1, bytesTotal: 7, mtimeNotPreserved: [], mtimeNotPreservedCount: 0,
        deleteSkipped: [], deleteFailed: [], warnings: [], reason: 'Copied',
      };
      const store = new MemoryTransferStore();
      const record = store.add(transferRecord({
        from: { serverId: 'src', path: file, jail: root },
        to: { serverId: 'dst', dir, jail: root },
        mode, conflict: 'overwrite', status: 'done', manifest, result,
      }));

      const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination) });

      expect(out.deleted).toEqual([]);
      expect(out.skipped).toContainEqual({ rel: '', reason: SAME_FILE_REASON });
      expect(out.sourceKept).toBe(true);
      expect(fs.readFileSync(file, 'utf8')).toBe('payload');
      expect(markerFiles(dir)).toEqual([]);
    });
  }
});
