import { describe, expect, it } from 'vitest';
import { AuditActions, type AuditLogEntry } from '@/lib/audit/logger';
import { cancelTransfer, deleteTransferSource, DeleteSourceError, recoverInterruptedTransfers, runTransferJob } from './runner';
import { deferred, FakePort } from './testing/fake-port';
import { MemoryTransferStore, transferRecord } from './testing/fake-store';
import { DEFAULT_TRANSFER_LIMITS, type TransferLimits, type TransferResult } from './types';

const LIMITS: TransferLimits = { ...DEFAULT_TRANSFER_LIMITS, maxBytes: 1_000_000, maxFiles: 1000, maxFileBytes: 1_000_000 };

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
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));
    const audits: AuditLogEntry[] = [];
    const out = await deleteTransferSource(record.id, { scope: 'verified', userId: 'user-1', deps: deps(store, source, destination, audits) });
    expect(out.deleted.sort()).toEqual(['', 'a.txt', 'b.txt']);
    expect(out.sourceKept).toBe(false);
    expect(source.nodes.has('/data')).toBe(false);
    const saved = await store.get(record.id);
    expect(saved?.result?.manualDelete?.scope).toBe('verified');
    expect(audits.filter(a => a.action === AuditActions.TRANSFER_DELETE_SOURCE)).toHaveLength(2);
    expect(audits.every(a => !(a.details ?? '').includes('"a"'))).toBe(true);
  });

  it('allows the all scope only for a failed verification, and audits the warning', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a', '/data/b.txt': 'b' } });
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const failedResult = result({ verified: false, verifiedRels: ['a.txt'], copied: 1, failed: [{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }] });
    const record = store.add(transferRecord({ status: 'failed', manifest, result: failedResult }));
    const audits: AuditLogEntry[] = [];
    const out = await deleteTransferSource(record.id, { scope: 'all', userId: 'user-1', deps: deps(store, source, destination, audits) });
    expect(out.deleted.sort()).toEqual(['', 'a.txt', 'b.txt']);
    expect(audits.filter(a => a.action === AuditActions.TRANSFER_DELETE_SOURCE).every(a => (a.details ?? '').includes('"warning":true'))).toBe(true);
  });

  it('refuses the all scope when the copy verified', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data/a.txt': 'a' } });
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const record = store.add(transferRecord({ status: 'done', manifest, result: result() }));
    await expect(deleteTransferSource(record.id, { scope: 'all', deps: deps(store, source, destination, []) }))
      .rejects.toMatchObject({ code: 'SCOPE_ALL_REFUSED' } as Partial<DeleteSourceError>);
  });

  it('refuses a verified delete when no file verified', async () => {
    const source = new FakePort({ serverId: 'source', initial: { '/data': { kind: 'dir' } } });
    const destination = new FakePort({ serverId: 'destination' });
    const store = new MemoryTransferStore();
    const failedResult = result({ verified: false, copied: 0, verifiedRels: [], failed: [{ rel: 'a.txt', reason: 'hash', stage: 'verify' }] });
    const record = store.add(transferRecord({ status: 'failed', manifest, result: failedResult }));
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
