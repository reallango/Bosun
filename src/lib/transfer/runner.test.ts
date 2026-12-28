import { describe, expect, it } from 'vitest';
import { AuditActions, type AuditLogEntry } from '@/lib/audit/logger';
import { cancelTransfer, deleteTransferSource, DeleteSourceError, recoverInterruptedTransfers, runTransferJob } from './runner';
import { deferred, FakePort } from './testing/fake-port';
import { oneStorage, preserveOverwriteMtime } from './testing/fake-same-storage';
import { MemoryTransferStore, transferRecord } from './testing/fake-store';
import { DEFAULT_TRANSFER_LIMITS, type TransferLimits, type TransferResult } from './types';

const LIMITS: TransferLimits = { ...DEFAULT_TRANSFER_LIMITS, maxBytes: 1_000_000, maxFiles: 1000, maxFileBytes: 1_000_000 };

const markers = (port: FakePort): string[] =>
  Array.from(port.nodes.keys()).filter(key => key.includes('.bosun-same-storage-'));

function deps(store: MemoryTransferStore, source: FakePort, destination: FakePort, audits: AuditLogEntry[]) {
  return {
    store,
    createPort: async (serverId: string) => (serverId === source.serverId ? source : destination),
    audit: async (entry: AuditLogEntry) => { audits.push(entry); },
    loadLimits: async () => LIMITS,
    now: () => 5000,
    progressMs: 0,
  };
}

function result(overrides: Partial<TransferResult> = {}): TransferResult {
  return {
    verified: true, copied: 2, moved: 0, deleted: [], verifiedRels: ['a.txt', 'b.txt'],
    verifiedHashes: {
      'a.txt': 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
      'b.txt': '3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d',
    }, skipped: [], failed: [],
    sourceKept: true, sourceRoot: '/data', destinationRoot: '/dest/data', bytesCopied: 2,
    filesTotal: 2, bytesTotal: 2, mtimeNotPreserved: [], mtimeNotPreservedCount: 0,
    deleteSkipped: [], deleteFailed: [], warnings: [], reason: 'Copied',
    ...overrides,
  };
}

const manifest = {
  root: '/data', kind: 'dir' as const,
  entries: [
    { rel: 'a.txt', kind: 'file' as const, size: 1, modified: 1000 },
    { rel: 'b.txt', kind: 'file' as const, size: 1, modified: 1000 },
  ],
  files: 2, bytes: 2, truncated: false,
};

describe('the transfer runner', () => {
  it('runs a job to done and audits both servers without file contents', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'secret-content' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest': { kind: 'dir' } } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord());
    const audits: AuditLogEntry[] = [];
    await runTransferJob(record.id, { deps: deps(store, source, destination, audits) });

    const done = await store.get(record.id);
    expect(done?.status).toBe('done');
    expect(done?.result?.verified).toBe(true);
    expect(done?.manifest?.files).toBe(1);
    expect(audits.filter(a => a.action === AuditActions.TRANSFER_START)).toHaveLength(2);
    expect(audits.filter(a => a.action === AuditActions.TRANSFER_COMPLETE)).toHaveLength(2);
    expect(new Set(audits.map(a => a.serverId))).toEqual(new Set(['source', 'destination']));
    expect(audits.every(a => !(a.details ?? '').includes('secret-content'))).toBe(true);
  });

  it('records a pre-flight failure without moving a byte', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest': { kind: 'dir' } }, free: 0 });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord());
    const audits: AuditLogEntry[] = [];
    await runTransferJob(record.id, { deps: deps(store, source, destination, audits) });
    expect((await store.get(record.id))?.status).toBe('failed');
    expect(source.calls.openDownload).toBe(0);
    expect(audits.filter(a => a.action === AuditActions.TRANSFER_COMPLETE)).toHaveLength(2);
  });

  it('deletes only verified items with the verified scope', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));
    const audits: AuditLogEntry[] = [];
    const out = await deleteTransferSource(record.id, { scope: 'verified', userId: 'user-1', deps: deps(store, source, destination, audits) });
    expect(out.deleted.sort()).toEqual(['', 'a.txt', 'b.txt']);
    expect(out.sourceKept).toBe(false);
    expect(source.nodes.has('/data')).toBe(false);
    const saved = await store.get(record.id);
    expect(saved?.result?.manualDelete?.scope).toBe('verified');
    expect(markers(destination)).toEqual([]);
    expect(audits.filter(a => a.action === AuditActions.TRANSFER_DELETE_SOURCE)).toHaveLength(2);
    expect(audits.every(a => !(a.details ?? '').includes('"a"'))).toBe(true);
  });

  it('refuses the all scope for a failed verification and touches nothing', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const failedResult = result({ verified: false, verifiedRels: ['a.txt'], copied: 1, failed: [{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }] });
    const record = store.add(transferRecord({ status: 'failed', manifest, result: failedResult }));
    await expect(deleteTransferSource(record.id, { scope: 'all', userId: 'user-1', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'SCOPE_ALL_REFUSED' } as Partial<DeleteSourceError>);
    expect(source.calls.deleteVerified).toBe(0);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
  });

  it('refuses the all scope when the copy verified', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a' } });
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));
    await expect(deleteTransferSource(record.id, { scope: 'all', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'SCOPE_ALL_REFUSED' } as Partial<DeleteSourceError>);
  });

  it('refuses a verified delete when the copy is not verified', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data': { kind: 'dir' } } });
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const failedResult = result({ verified: false, copied: 0, verifiedRels: [], failed: [{ rel: 'a.txt', reason: 'hash', stage: 'verify' }] });
    const record = store.add(transferRecord({ status: 'failed', manifest, result: failedResult }));
    await expect(deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'COPY_NOT_VERIFIED' } as Partial<DeleteSourceError>);
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('refuses a verified delete when no file verified', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data': { kind: 'dir' } } });
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const emptyResult = result({ verified: true, copied: 0, verifiedRels: [], verifiedHashes: {}, failed: [] });
    const record = store.add(transferRecord({ status: 'done', manifest, result: emptyResult }));
    await expect(deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'NO_VERIFIED_ITEMS' } as Partial<DeleteSourceError>);
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('refuses delete-source before the transfer finished', async () => {
    const source = new FakePort({ serverId: 'source' });
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'running', manifest, result: null }));
    await expect(deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'TRANSFER_NOT_FINISHED' } as Partial<DeleteSourceError>);
  });

  it('refuses cancellation once the delete step started', async () => {
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'deleting' }));
    expect(await cancelTransfer(record.id, { deps: { store } })).toEqual({ ok: false, reason: 'too-late' });
  });

  it('stores the staging folder on the job while the copy runs, so a restart can name it', async () => {
    const gate = deferred();
    const source = new FakePort({ serverId: 'source', initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest': { kind: 'dir' } }, gates: { openUpload: gate } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord());
    const audits: AuditLogEntry[] = [];
    const running = runTransferJob(record.id, { deps: deps(store, source, destination, audits) });
    let mid: TransferResult | null = null;
    for (let i = 0; i < 200 && !mid; i += 1) {
      const row = await store.get(record.id);
      if (row?.result?.leftovers?.length) mid = row.result;
      else await new Promise(resolve => setTimeout(resolve, 1));
    }
    expect(mid?.leftovers).toEqual([{ serverId: 'destination', path: `/dest/.bosun-transfer-${record.id}`, reason: expect.stringContaining('staging folder') }]);
    gate.resolve();
    await running;
    expect((await store.get(record.id))?.result?.leftovers).toEqual([]);
  });

  it('recovers interrupted transfers through the store', async () => {
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'running' }));
    expect(await recoverInterruptedTransfers({ store, audit: async () => undefined })).toBe(1);
    expect((await store.get(record.id))?.status).toBe('failed');
  });
});

describe('a discarded folder copy never lets its source be deleted', () => {
  const folderFiles = { '/data': { kind: 'dir' as const }, '/data/a.txt': 'a', '/data/b.txt': 'bb', '/data/c.txt': 'ccc' };

  it('refuses delete-source after a cancelled folder transfer and keeps every source file', async () => {
    const source = new FakePort({ serverId: 'source', initial: folderFiles, downloadDelayMs: 25 });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest': { kind: 'dir' } } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord());
    const shared = deps(store, source, destination, []);
    const controller = new AbortController();
    const running = runTransferJob(record.id, {
      signal: controller.signal,
      deps: { ...shared, loadLimits: async () => ({ ...LIMITS, streams: 1 }) },
    });
    for (let i = 0; i < 2000; i += 1) {
      const row = await store.get(record.id);
      if ((row?.filesDone ?? 0) >= 1) break;
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    controller.abort();
    await running;

    const cancelled = await store.get(record.id);
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.result?.verified).toBe(false);
    expect(cancelled?.result?.verifiedRels).toEqual([]);
    expect(destination.nodes.has('/dest/data')).toBe(false);

    await expect(deleteTransferSource(record.id, { scope: 'verified', deps: shared }))
      .rejects.toMatchObject({ code: 'COPY_NOT_VERIFIED' } as Partial<DeleteSourceError>);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
    expect(source.nodes.has('/data/c.txt')).toBe(true);
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('refuses delete-source after one file of a folder copy failed, keeping the verified source file', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a', '/data/b.txt': 'bb' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest': { kind: 'dir' } }, corruptUpload: ['b.txt'] });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord());
    const shared = deps(store, source, destination, []);
    await runTransferJob(record.id, { deps: shared });

    const failed = await store.get(record.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.result?.verified).toBe(false);
    expect(failed?.result?.verifiedRels).toEqual([]);

    await expect(deleteTransferSource(record.id, { scope: 'verified', deps: shared }))
      .rejects.toMatchObject({ code: 'COPY_NOT_VERIFIED' } as Partial<DeleteSourceError>);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('refuses a stored record that claims verified files although its copy failed verification', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    // The stale record claims a.txt verified, and a copy of it is even at the destination; only result.verified may stop it.
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({
      status: 'failed', manifest,
      result: result({
        verified: false, copied: 1,
        failed: [{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }],
      }),
    }));
    await expect(deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'COPY_NOT_VERIFIED' } as Partial<DeleteSourceError>);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
    expect(source.calls.deleteVerified).toBe(0);
  });
});

describe('a manual delete rechecks the destination copy', () => {
  it('skips a source file whose verified copy is missing at the destination', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    // Only a.txt is still at the destination; b.txt was removed there after the copy.
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted).toContain('a.txt');
    expect(out.skipped).toContainEqual({ rel: 'b.txt', reason: 'the verified copy is no longer at the destination' });
    expect(out.sourceKept).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
    expect(source.nodes.has('/data/a.txt')).toBe(false);
  });

  it('skips a same-size destination file whose content changed, and keeps the source', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: {
      '/dest/data/a.txt': { kind: 'file', data: 'a', modified: 2000 },
      '/dest/data/b.txt': { kind: 'file', data: 'c', modified: 2000 },
    } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted).toContain('a.txt');
    expect(out.deleted).not.toContain('b.txt');
    expect(out.skipped).toContainEqual({ rel: 'b.txt', reason: 'the destination copy no longer has the verified content' });
    expect(out.sourceKept).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
  });

  it('deletes when the mtime differs but the content still matches', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: {
      '/dest/data/a.txt': { kind: 'file', data: 'a', modified: 2000 },
      '/dest/data/b.txt': { kind: 'file', data: 'b', modified: 2000 },
    } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted.sort()).toEqual(['', 'a.txt', 'b.txt']);
    expect(out.sourceKept).toBe(false);
    expect(source.nodes.has('/data/a.txt')).toBe(false);
    expect(source.nodes.has('/data/b.txt')).toBe(false);
  });

  it('keeps the source when a destination subfolder is now a link', async () => {
    const folderManifest = {
      root: '/data', kind: 'dir' as const,
      entries: [
        { rel: 'sub', kind: 'dir' as const, size: 0, modified: 1000 },
        { rel: 'sub/b.txt', kind: 'file' as const, size: 1, modified: 1000 },
      ],
      files: 1, bytes: 1, truncated: false,
    };
    const source = new FakePort({ serverId: 'source', initial: { '/data/sub/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/sub': { kind: 'link', target: '/elsewhere' } } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({
      status: 'done', manifest: folderManifest,
      result: result({ copied: 1, filesTotal: 1, verifiedRels: ['sub/b.txt'], verifiedHashes: { 'sub/b.txt': result().verifiedHashes!['b.txt'] } }),
    }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted).toEqual([]);
    expect(out.skipped).toContainEqual({ rel: 'sub', reason: 'the destination folder is no longer a folder at the destination' });
    expect(out.skipped).toContainEqual({ rel: 'sub/b.txt', reason: 'the destination folder is no longer a folder at the destination' });
    expect(out.sourceKept).toBe(true);
    expect(source.nodes.has('/data/sub/b.txt')).toBe(true);
  });

  it('keeps the source when a destination subfolder is missing', async () => {
    const folderManifest = {
      root: '/data', kind: 'dir' as const,
      entries: [
        { rel: 'sub', kind: 'dir' as const, size: 0, modified: 1000 },
        { rel: 'sub/b.txt', kind: 'file' as const, size: 1, modified: 1000 },
      ],
      files: 1, bytes: 1, truncated: false,
    };
    const source = new FakePort({ serverId: 'source', initial: { '/data/sub/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data': { kind: 'dir' } } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({
      status: 'done', manifest: folderManifest,
      result: result({ copied: 1, filesTotal: 1, verifiedRels: ['sub/b.txt'], verifiedHashes: { 'sub/b.txt': result().verifiedHashes!['b.txt'] } }),
    }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted).toEqual([]);
    expect(out.skipped).toContainEqual({ rel: 'sub', reason: 'the destination folder is no longer at the destination' });
    expect(out.skipped).toContainEqual({ rel: 'sub/b.txt', reason: 'the destination folder is no longer at the destination' });
    expect(out.sourceKept).toBe(true);
    expect(source.nodes.has('/data/sub/b.txt')).toBe(true);
  });

  it('skips files a truncated destination tree does not cover', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' }, treeLimit: 1 });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted).toContain('a.txt');
    expect(out.deleted).not.toContain('b.txt');
    expect(out.skipped).toContainEqual({ rel: 'b.txt', reason: 'the destination listing was truncated before this file' });
    expect(out.sourceKept).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
  });

  it('skips files under a destination subfolder the tree could not read', async () => {
    const folderManifest = {
      root: '/data', kind: 'dir' as const,
      entries: [
        { rel: 'sub', kind: 'dir' as const, size: 0, modified: 1000 },
        { rel: 'sub/b.txt', kind: 'file' as const, size: 1, modified: 1000 },
      ],
      files: 1, bytes: 1, truncated: false,
    };
    const source = new FakePort({ serverId: 'source', initial: { '/data/sub/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/sub/b.txt': 'b' }, unreadableDirs: ['sub'] });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({
      status: 'done', manifest: folderManifest,
      result: result({ copied: 1, filesTotal: 1, verifiedRels: ['sub/b.txt'], verifiedHashes: { 'sub/b.txt': result().verifiedHashes!['b.txt'] } }),
    }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted).toEqual([]);
    expect(out.skipped).toContainEqual({ rel: 'sub/b.txt', reason: 'the destination folder could not be read at the destination' });
    expect(out.sourceKept).toBe(true);
    expect(source.nodes.has('/data/sub/b.txt')).toBe(true);
  });

  it('skips a source file whose destination copy has a different size', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b plus more' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted).toContain('a.txt');
    expect(out.skipped).toContainEqual({ rel: 'b.txt', reason: 'the destination copy no longer has the verified size' });
    expect(out.sourceKept).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
  });
});

describe('two server entries over one storage', () => {
  const fileRecord = (mode: 'copy' | 'move') => transferRecord({
    from: { serverId: 'source', path: '/home/u/s/b.txt' },
    to: { serverId: 'destination', dir: '/home/u/s' },
    mode, conflict: 'overwrite',
  });

  it('does not delete the source of a copy that overwrote itself', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/home/u/s': { kind: 'dir' }, '/home/u/s/b.txt': 'payload' } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);
    preserveOverwriteMtime(destination);
    const store = new MemoryTransferStore();
    const record = store.add(fileRecord('copy'));
    const shared = deps(store, source, destination, []);

    await runTransferJob(record.id, { deps: shared });
    const copied = await store.get(record.id);
    expect(copied?.status).toBe('done');
    expect(copied?.result?.verified).toBe(true);

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: shared });

    expect(out.deleted).toEqual([]);
    expect(out.sourceKept).toBe(true);
    expect(out.skipped.some(item => item.rel === '' && item.reason.includes('same file'))).toBe(true);
    expect(source.nodes.get('/home/u/s/b.txt')?.data.toString()).toBe('payload');
    expect(markers(destination)).toEqual([]);
  });

  it('does not delete the source after a move that overwrote itself', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/home/u/s': { kind: 'dir' }, '/home/u/s/b.txt': 'payload' } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);
    preserveOverwriteMtime(destination);
    const store = new MemoryTransferStore();
    const record = store.add(fileRecord('move'));
    const shared = deps(store, source, destination, []);

    await runTransferJob(record.id, { deps: shared });
    const moved = await store.get(record.id);
    expect(moved?.status).toBe('done');
    expect(moved?.result?.verified).toBe(true);
    expect(moved?.result?.sourceKept).toBe(true);
    expect(moved?.result?.moved).toBe(0);
    expect(source.nodes.get('/home/u/s/b.txt')?.data.toString()).toBe('payload');

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: shared });

    expect(out.deleted).toEqual([]);
    expect(out.sourceKept).toBe(true);
    expect(source.nodes.has('/home/u/s/b.txt')).toBe(true);
    expect(markers(destination)).toEqual([]);
  });

  it('keeps the source of a service retry when both entries reach one storage', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/home/u/s': { kind: 'dir' }, '/home/u/s/b.txt': 'a' } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({
      from: { serverId: 'source', path: '/home/u/s/b.txt' },
      to: { serverId: 'destination', dir: '/home/u/s' },
      mode: 'copy', conflict: 'overwrite', status: 'done',
      manifest: {
        root: '/home/u/s/b.txt', kind: 'file' as const,
        entries: [{ rel: '', kind: 'file' as const, size: 1, modified: 1000 }],
        files: 1, bytes: 1, truncated: false,
      },
      result: result({
        verifiedRels: [''], verifiedHashes: { '': result().verifiedHashes!['a.txt'] },
        copied: 1, bytesCopied: 1, filesTotal: 1, bytesTotal: 1,
        sourceRoot: '/home/u/s/b.txt', destinationRoot: '/home/u/s/b.txt',
      }),
    }));

    const out = await deleteTransferSource(record.id, {
      scope: 'verified', account: 'service', deps: deps(store, source, destination, []),
    });

    expect(out.deleted).toEqual([]);
    expect(out.sourceKept).toBe(true);
    expect(out.skipped.some(item => item.rel === '' && item.reason.includes('same file'))).toBe(true);
    expect(source.nodes.has('/home/u/s/b.txt')).toBe(true);
    expect(markers(destination)).toEqual([]);
  });

  it('keeps a folder source whose copy is the same folder, checked per directory', async () => {
    const source = new FakePort({ serverId: 'source', initial: {
      '/home/u/s': { kind: 'dir' }, '/home/u/s/sub': { kind: 'dir' }, '/home/u/s/sub/b.txt': 'b',
    } });
    const destination = new FakePort({ serverId: 'destination' });
    oneStorage(source, destination);
    const store = new MemoryTransferStore();
    const folderManifest = {
      root: '/home/u/s', kind: 'dir' as const,
      entries: [
        { rel: 'sub', kind: 'dir' as const, size: 0, modified: 1000 },
        { rel: 'sub/b.txt', kind: 'file' as const, size: 1, modified: 1000 },
      ],
      files: 1, bytes: 1, truncated: false,
    };
    const record = store.add(transferRecord({
      from: { serverId: 'source', path: '/home/u/s' },
      to: { serverId: 'destination', dir: '/home/u' },
      mode: 'move', conflict: 'overwrite', status: 'done',
      manifest: folderManifest,
      result: result({
        verifiedRels: ['sub/b.txt'],
        verifiedHashes: { 'sub/b.txt': '3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d' },
        copied: 1, bytesCopied: 1, filesTotal: 1, bytesTotal: 1,
        sourceRoot: '/home/u/s', destinationRoot: '/home/u/s',
      }),
    }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted).toEqual([]);
    expect(out.sourceKept).toBe(true);
    expect(out.skipped).toContainEqual(expect.objectContaining({ rel: 'sub/b.txt' }));
    expect(out.skipped.some(item => item.rel === 'sub' && item.reason.includes('same folder'))).toBe(true);
    expect(out.skipped.some(item => item.rel === '' && item.reason.includes('same folder'))).toBe(true);
    expect(source.nodes.has('/home/u/s/sub/b.txt')).toBe(true);
    expect(markers(destination)).toEqual([]);
  });

  it('keeps the source when the destination cannot be probed', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));
    destination.setOptions({ fail: { upload: true } });

    await expect(deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'SAME_STORAGE_UNKNOWN' } as Partial<DeleteSourceError>);

    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
    expect(markers(destination)).toEqual([]);
  });

  it('still deletes on two separate storages and leaves no marker', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted.sort()).toEqual(['', 'a.txt', 'b.txt']);
    expect(out.skipped).toEqual([]);
    expect(out.sourceKept).toBe(false);
    expect(source.nodes.has('/data')).toBe(false);
    expect(markers(source)).toEqual([]);
    expect(markers(destination)).toEqual([]);
  });
});

describe('the manual source delete as the admin account', () => {
  it('runs the service account for the verified scope, records it and audits it on both servers', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));
    const audits: AuditLogEntry[] = [];
    const out = await deleteTransferSource(record.id, {
      scope: 'verified', account: 'service', userId: 'user-1', deps: deps(store, source, destination, audits),
    });
    expect(source.deleteAccounts).toEqual(['service']);
    expect(source.calls.list).toBe(1);
    expect(out.deleted.sort()).toEqual(['', 'a.txt', 'b.txt']);
    expect(out.sourceKept).toBe(false);
    const saved = await store.get(record.id);
    expect(saved?.result?.manualDelete?.account).toBe('service');
    const entries = audits.filter(a => a.action === AuditActions.TRANSFER_DELETE_SOURCE);
    expect(entries).toHaveLength(2);
    expect(entries.every(entry => (entry.details ?? '').includes('"account":"service"'))).toBe(true);
    expect(new Set(entries.map(entry => entry.serverId))).toEqual(new Set(['source', 'destination']));
    // Never a credential: the details carry only the account name.
    expect(entries.every(entry => !/(password|secret|token)/i.test(entry.details ?? ''))).toBe(true);
  });

  it('refuses the service retry when the widget account cannot list the source folder', async () => {
    const source = new FakePort({
      serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' }, unlistableDirs: ['/data'],
    });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));

    await expect(deleteTransferSource(record.id, {
      scope: 'verified', account: 'service', deps: deps(store, source, destination, []),
    })).rejects.toMatchObject({ code: 'SAME_STORAGE_UNKNOWN' } as Partial<DeleteSourceError>);

    expect(source.calls.list).toBe(1);
    expect(source.calls.deleteVerified).toBe(0);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
    expect(markers(destination)).toEqual([]);
  });

  it('uses the widget account when no account is named', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));
    const audits: AuditLogEntry[] = [];
    await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, audits) });
    expect(source.deleteAccounts).toEqual(['widget']);
    expect(audits.filter(a => a.action === AuditActions.TRANSFER_DELETE_SOURCE).every(a => (a.details ?? '').includes('"account":"widget"'))).toBe(true);
  });

  it('refuses the all scope with the admin account and touches nothing', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const failedResult = result({ verified: false, copied: 1, verifiedRels: [], failed: [{ rel: 'a.txt', reason: 'hash', stage: 'verify' }] });
    const record = store.add(transferRecord({ status: 'failed', manifest, result: failedResult }));
    await expect(deleteTransferSource(record.id, { scope: 'all', account: 'service', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'SCOPE_ALL_REFUSED' } as Partial<DeleteSourceError>);
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('is idempotent: a second verified delete reports the removed items as already gone, never as failures', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));
    const shared = deps(store, source, destination, []);
    await deleteTransferSource(record.id, { scope: 'verified', deps: shared });
    const again = await deleteTransferSource(record.id, { scope: 'verified', account: 'service', deps: shared });
    expect(again.deleted).toEqual([]);
    expect(again.failed).toEqual([]);
    expect(again.skipped).toHaveLength(3);
    expect(again.skipped.every(item => /already gone|not found/.test(item.reason))).toBe(true);
  });
});

describe('a retry that finishes a partly refused delete', () => {
  it('clears the refused entry, reports the already deleted item as gone and marks the source removed', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' }, deletePartialFail: ['b.txt'] });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));
    const shared = deps(store, source, destination, []);

    const first = await deleteTransferSource(record.id, { scope: 'verified', deps: shared });
    expect(first.failed).toEqual([{ rel: 'b.txt', reason: 'permission denied' }]);
    expect(first.sourceKept).toBe(true);
    const afterFirst = await store.get(record.id);
    expect(afterFirst?.result?.deleteFailed).toEqual([{ rel: 'b.txt', reason: 'permission denied' }]);

    source.setOptions({ deletePartialFail: [] });
    const second = await deleteTransferSource(record.id, { scope: 'verified', account: 'service', deps: shared });
    expect(second.failed).toEqual([]);
    expect(second.deleted.sort()).toEqual(['', 'b.txt']);
    expect(second.sourceKept).toBe(false);
    const afterSecond = await store.get(record.id);
    expect(afterSecond?.result?.sourceKept).toBe(false);
    expect(afterSecond?.result?.deleteFailed).toEqual([]);
    expect(afterSecond?.result?.deleted.sort()).toEqual(['', 'a.txt', 'b.txt']);
    expect(afterSecond?.result?.manualDelete?.account).toBe('service');
  });

  it('keeps the source when a file cannot be inspected for want of permission', async () => {
    // A private folder the service account cannot enter looks "absent" to a plain test; the script now answers
    // permission denied instead, so the runner must keep the source and record a permission failure.
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' }, deletePartialFail: ['b.txt'] });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));

    const out = await deleteTransferSource(record.id, {
      scope: 'verified', account: 'service', deps: deps(store, source, destination, []),
    });

    expect(out.failed).toEqual([{ rel: 'b.txt', reason: 'permission denied' }]);
    expect(out.sourceKept).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(true);
    const saved = await store.get(record.id);
    expect(saved?.result?.sourceKept).toBe(true);
    expect(saved?.result?.deleteFailed).toEqual([{ rel: 'b.txt', reason: 'permission denied' }]);
    expect(saved?.result?.failed).toEqual([{ rel: 'b.txt', reason: 'permission denied', stage: 'delete' }]);
  });
});

const treeManifest = {
  root: '/data', kind: 'dir' as const,
  entries: [
    { rel: 'sub', kind: 'dir' as const, size: 0, modified: 1000 },
    { rel: 'sub/deeper', kind: 'dir' as const, size: 0, modified: 1000 },
    { rel: 'a.txt', kind: 'file' as const, size: 1, modified: 1000 },
    { rel: 'sub/b.txt', kind: 'file' as const, size: 1, modified: 1000 },
  ],
  files: 2, bytes: 2, truncated: false,
};

const treeResult = (overrides: Partial<TransferResult> = {}): TransferResult => result({
  copied: 2, filesTotal: 2, verifiedRels: ['a.txt', 'sub/b.txt'],
  verifiedHashes: {
    'a.txt': 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
    'sub/b.txt': '3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d',
  },
  ...overrides,
});

describe('the folder order of a manual source delete', () => {
  it('removes the whole source in one call, deepest folder first and the root last', async () => {
    const source = new FakePort({ serverId: 'source', initial: {
      '/data/sub/deeper': { kind: 'dir' }, '/data/a.txt': 'a', '/data/sub/b.txt': 'b',
    } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/sub/b.txt': 'b', '/dest/data/sub/deeper': { kind: 'dir' } } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest: treeManifest, result: treeResult() }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    // The script removes folders in the order it is given, so the root may not come before its children.
    expect(source.deletes[0].dirs).toEqual(['sub/deeper', 'sub', '']);
    expect(source.calls.deleteVerified).toBe(1);
    expect(new Set(out.deleted)).toEqual(new Set(['', 'a.txt', 'sub', 'sub/deeper', 'sub/b.txt']));
    expect(out.skipped).toEqual([]);
    expect(out.sourceKept).toBe(false);
    const saved = await store.get(record.id);
    expect(saved?.result?.sourceKept).toBe(false);
    expect(saved?.status).toBe('done');
  });

  it('still keeps a folder that really holds something, and the source with it', async () => {
    const source = new FakePort({ serverId: 'source', initial: {
      '/data/sub/deeper': { kind: 'dir' }, '/data/a.txt': 'a', '/data/sub/b.txt': 'b', '/data/keep/x.txt': 'x',
    } });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/sub/b.txt': 'b', '/dest/data/sub/deeper': { kind: 'dir' } } });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest: treeManifest, result: treeResult() }));

    const out = await deleteTransferSource(record.id, { scope: 'verified', deps: deps(store, source, destination, []) });

    expect(out.deleted.sort()).toEqual(['a.txt', 'sub', 'sub/b.txt', 'sub/deeper'].sort());
    expect(out.skipped).toEqual([{ rel: '', reason: 'not empty' }]);
    expect(out.sourceKept).toBe(true);
    const saved = await store.get(record.id);
    expect(saved?.result?.sourceKept).toBe(true);
    expect(saved?.result?.deleteSkipped).toEqual([{ rel: '', reason: 'not empty' }]);
  });
});

describe('the job state after a manual delete', () => {
  const refusedMove = () => transferRecord({
    status: 'failed', mode: 'move', manifest,
    result: result({
      verified: true, copied: 2, moved: 1, deleted: ['a.txt'], sourceKept: true,
      deleteFailed: [{ rel: 'b.txt', reason: 'cannot delete the item: permission denied' }],
      failed: [{ rel: 'b.txt', reason: 'cannot delete the item: permission denied', stage: 'delete' }],
      warnings: ['the copy was verified, but some source items could not be deleted; they are kept'],
    }),
    message: 'Failed: cannot delete the item: permission denied',
  });

  it('turns a failed move into a finished one once the admin retry removed the rest', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' }, deletePartialFail: ['b.txt'] });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(refusedMove());
    const shared = deps(store, source, destination, []);

    // The automatic move already deleted a.txt; the widget account was refused b.txt.
    source.setOptions({ deletePartialFail: [] });
    await deleteTransferSource(record.id, { scope: 'verified', account: 'service', deps: shared });

    const saved = await store.get(record.id);
    expect(saved?.status).toBe('done');
    expect(saved?.message).toBe('Copied and verified 2 files (2 bytes) to /dest/data; the original was deleted with the admin account');
    // Nothing that is gone may stay listed as failed, and the stale delete warning goes with it.
    expect(saved?.result?.failed).toEqual([]);
    expect(saved?.result?.deleteFailed).toEqual([]);
    expect(saved?.result?.warnings).toEqual([]);
    expect(saved?.result?.sourceKept).toBe(false);
    // A move counts the files the manual delete removed too.
    expect(saved?.result?.moved).toBe(2);
  });

  it('keeps the job failed after a partial retry, listing only what really remains', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' }, deletePartialFail: ['b.txt'] });
    const destination = new FakePort({ serverId: 'destination', initial: { '/dest/data/a.txt': 'a', '/dest/data/b.txt': 'b' } });
    const store = new MemoryTransferStore();
    const record = store.add(refusedMove());
    const shared = deps(store, source, destination, []);

    await deleteTransferSource(record.id, { scope: 'verified', account: 'service', deps: shared });

    const saved = await store.get(record.id);
    expect(saved?.status).toBe('failed');
    // The rebuilt message names the reason of the attempt that really left the item behind.
    expect(saved?.message).toBe('Failed: permission denied');
    expect(saved?.result?.failed).toEqual([{ rel: 'b.txt', reason: 'permission denied', stage: 'delete' }]);
    expect(saved?.result?.deleteFailed).toEqual([{ rel: 'b.txt', reason: 'permission denied' }]);
    expect(saved?.result?.manualDelete?.serviceFailed).toEqual(['b.txt']);
    expect(saved?.result?.sourceKept).toBe(true);
  });

  it('never turns a job whose copy failed into a success, because its source can never be deleted', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({
      status: 'failed', manifest,
      result: result({
        verified: false, copied: 1, verifiedRels: ['a.txt'],
        failed: [{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }],
        sourceKept: true,
      }),
      message: 'Failed: hash mismatch',
    }));

    await expect(deleteTransferSource(record.id, { scope: 'all', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'SCOPE_ALL_REFUSED' } as Partial<DeleteSourceError>);

    const saved = await store.get(record.id);
    expect(saved?.status).toBe('failed');
    expect(saved?.result?.sourceKept).toBe(true);
    expect(saved?.result?.failed).toEqual([{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }]);
    expect(saved?.message).toBe('Failed: hash mismatch');
    expect(source.nodes.has('/data/a.txt')).toBe(true);
  });
});
