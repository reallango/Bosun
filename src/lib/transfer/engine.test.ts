import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { runTransferEngine } from './engine';
import { deferred, FakePort, type FakePortOptions } from './testing/fake-port';
import { oneStorage, preserveOverwriteMtime } from './testing/fake-same-storage';
import { DEFAULT_TRANSFER_LIMITS, type TransferLimits, type TransferRequest, type TransferResult } from './types';

const LIMITS: TransferLimits = { ...DEFAULT_TRANSFER_LIMITS, maxBytes: 1_000_000, maxFiles: 1000, maxFileBytes: 1_000_000, streams: 2 };

function pair(sourceOpts: FakePortOptions = {}, destOpts: FakePortOptions = {}) {
  const source = new FakePort({ serverId: 'source', family: 'posix', ...sourceOpts });
  const destination = new FakePort({ serverId: 'destination', family: 'posix', ...destOpts });
  return { source, destination };
}

function request(overrides: Partial<TransferRequest> = {}): TransferRequest {
  return {
    from: { serverId: 'source', path: '/data' },
    to: { serverId: 'destination', dir: '/dest' },
    mode: 'copy',
    conflict: 'skip',
    preserveMtime: true,
    ...overrides,
  };
}

const run = (source: FakePort, destination: FakePort, overrides: Partial<TransferRequest> = {}, opts: { signal?: AbortSignal; limits?: TransferLimits; onProgress?: (p: { filesDone: number; bytesDone: number }) => void; onResult?: (result: TransferResult) => void } = {}) =>
  runTransferEngine({
    jobId: 'job-1',
    request: request(overrides),
    source,
    destination,
    limits: opts.limits ?? LIMITS,
    signal: opts.signal,
    onProgress: opts.onProgress,
    onResult: opts.onResult,
  });

async function waitFor(check: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error('timed out waiting for the test condition');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

function file(port: FakePort, path: string): string | undefined {
  const node = port.nodes.get(path);
  return node?.kind === 'file' ? node.data.toString() : undefined;
}

/** Every temporary upload file this job left in a port's tree (the hidden staging folder is not one). */
function tempFiles(port: FakePort): string[] {
  return Array.from(port.nodes.entries())
    .filter(([key, node]) => node.kind === 'file' && key.includes('/.bosun-transfer-'))
    .map(([key]) => key);
}

describe('cross-server transfer engine', () => {
  it('copies a file and leaves the source byte-identical', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'hello world' } }, { initial: { '/dest': { kind: 'dir' } } });
    const before = source.snapshot();
    const outcome = await run(source, destination, { mode: 'copy' });
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.copied).toBe(1);
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.moved).toBe(0);
    expect(file(destination, '/dest/data/a.txt')).toBe('hello world');
    expect(source.snapshot()).toEqual(before);
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('copies a folder with nested and empty directories', async () => {
    const { source, destination } = pair({
      initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a', '/data/sub': { kind: 'dir' }, '/data/sub/b.txt': 'bb', '/data/empty': { kind: 'dir' } },
    }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('done');
    expect(outcome.result.copied).toBe(2);
    expect(file(destination, '/dest/data/a.txt')).toBe('a');
    expect(file(destination, '/dest/data/sub/b.txt')).toBe('bb');
    expect(destination.nodes.get('/dest/data/empty')?.kind).toBe('dir');
  });

  it('moves a file only after the three hashes agree', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'move me' } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.moved).toBe(1);
    expect(outcome.result.sourceKept).toBe(false);
    expect(file(destination, '/dest/a.txt')).toBe('move me');
    expect(source.nodes.has('/data/a.txt')).toBe(false);
  });

  it('keeps the source when a move reaches its own storage through a second server entry', async () => {
    const { source, destination } = pair({ initial: { '/home/u/s': { kind: 'dir' }, '/home/u/s/b.txt': 'payload' } });
    oneStorage(source, destination);
    preserveOverwriteMtime(destination);
    const outcome = await run(source, destination, {
      mode: 'move', conflict: 'overwrite',
      from: { serverId: 'source', path: '/home/u/s/b.txt' },
      to: { serverId: 'destination', dir: '/home/u/s' },
    });
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.moved).toBe(0);
    expect(source.nodes.get('/home/u/s/b.txt')?.data.toString()).toBe('payload');
    expect(Array.from(destination.nodes.keys()).filter(key => key.includes('.bosun-same-storage-'))).toEqual([]);
  });

  it('moves a folder and removes it only when every item was verified and deleted', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a', '/data/sub/b.txt': 'bb' } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.moved).toBe(2);
    expect(outcome.result.sourceKept).toBe(false);
    expect(source.nodes.has('/data')).toBe(false);
  });

  it('keeps the source when the destination hash does not match the relayed bytes', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'payload' } }, { initial: { '/dest': { kind: 'dir' } }, corruptUpload: ['a.txt'] });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.verified).toBe(false);
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.failed.some(f => f.reason.includes('destination file does not match'))).toBe(true);
    expect(file(source, '/data/a.txt')).toBe('payload');
    expect(source.calls.deleteVerified).toBe(0);
    expect(destination.nodes.has('/dest/a.txt')).toBe(false);
  });

  it('keeps the source when it changed during the copy', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'payload' }, changeSourceAfterDownload: ['/data/a.txt'] }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.failed.some(f => f.reason.includes('source changed during the copy'))).toBe(true);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('treats a short destination as a verification failure and removes it', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': '1234567890' } }, { initial: { '/dest': { kind: 'dir' } }, truncateUpload: ['a.txt'] });
    const outcome = await run(source, destination, { mode: 'copy' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.verified).toBe(false);
    expect(destination.nodes.has('/dest/a.txt')).toBe(false);
    expect(file(source, '/data/a.txt')).toBe('1234567890');
  });

  it('refuses before any byte when the destination has too little free space', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': '1234567890' } }, { initial: { '/dest': { kind: 'dir' } }, free: 5 });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('failed');
    expect(outcome.result.copied).toBe(0);
    expect(source.calls.openDownload).toBe(0);
    expect(destination.calls.openUpload).toBe(0);
    expect(outcome.result.failed.some(f => f.reason.includes('free bytes'))).toBe(true);
  });

  it('records an upload error mid-file and keeps the source', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': '0123456789' } }, { initial: { '/dest': { kind: 'dir' } }, uploadErrorAt: { 'a.txt': 3 }, uploadError: { 'a.txt': 'connection reset' } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.failed.some(f => f.reason.includes('connection reset'))).toBe(true);
    expect(file(source, '/data/a.txt')).toBe('0123456789');
    expect(destination.nodes.has('/dest/a.txt')).toBe(false);
  });

  it('records a download error mid-file and keeps the source', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': '0123456789' }, downloadErrorAt: { '/data/a.txt': 3 } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.failed.some(f => f.reason.includes('download failed mid-file') || f.reason.includes('bytes did not pass'))).toBe(true);
    expect(file(source, '/data/a.txt')).toBe('0123456789');
  });

  it('cancels a file in flight and leaves no destination item', async () => {
    const gate = deferred();
    const { source, destination } = pair({ initial: { '/data/a.txt': 'payload' } }, { initial: { '/dest': { kind: 'dir' } }, gates: { openUpload: gate } });
    const controller = new AbortController();
    const promise = run(source, destination, {}, { signal: controller.signal });
    await waitFor(() => destination.calls.openUpload === 1);
    controller.abort();
    gate.resolve();
    const outcome = await promise;
    expect(outcome.status).toBe('cancelled');
    expect(outcome.result.sourceKept).toBe(true);
    expect(destination.nodes.has('/dest/a.txt')).toBe(false);
    expect(file(source, '/data/a.txt')).toBe('payload');
    expect(source.aborts.some(a => a.startsWith('download:'))).toBe(true);
    expect(destination.aborts.some(a => a.startsWith('upload:'))).toBe(true);
  });


  it('cancels while bytes are moving and leaves no destination item', async () => {
    const { source, destination } = pair({
      initial: { '/data/a.txt': 'x'.repeat(64 * 1024) }, chunkSize: 1024, downloadDelayMs: 1,
    }, { initial: { '/dest': { kind: 'dir' } } });
    const controller = new AbortController();
    const outcome = await run(source, destination, {}, {
      signal: controller.signal,
      onProgress: progress => { if (progress.bytesDone >= 2048) controller.abort(); },
    });
    expect(outcome.status).toBe('cancelled');
    expect(outcome.result.sourceKept).toBe(true);
    expect(destination.nodes.has('/dest/a.txt')).toBe(false);
    expect(file(source, '/data/a.txt')).toBe('x'.repeat(64 * 1024));
    expect(source.aborts.some(a => a.startsWith('download:'))).toBe(true);
    expect(destination.aborts.some(a => a.startsWith('upload:'))).toBe(true);
  });

  it('cancels between files and cleans the staging folder', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a', '/data/b.txt': 'bb' } }, { initial: { '/dest': { kind: 'dir' } } });
    const controller = new AbortController();
    const outcome = await run(source, destination, {}, {
      signal: controller.signal,
      limits: { ...LIMITS, streams: 1 },
      onProgress: progress => { if (progress.filesDone === 1) controller.abort(); },
    });
    expect(outcome.status).toBe('cancelled');
    expect(source.snapshot()['/data/a.txt']).toBeDefined();
    expect(source.snapshot()['/data/b.txt']).toBeDefined();
    expect(destination.nodes.has('/dest/data')).toBe(false);
    const staging = Array.from(destination.nodes.keys()).filter(key => key.includes('.bosun-transfer-'));
    expect(staging).toEqual([]);
  });

  it('does not claim a staged file as verified when a folder copy is cancelled', async () => {
    const { source, destination } = pair({
      initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a', '/data/b.txt': 'bb', '/data/c.txt': 'ccc' }, downloadDelayMs: 25,
    }, { initial: { '/dest': { kind: 'dir' } } });
    const controller = new AbortController();
    const outcome = await run(source, destination, {}, {
      signal: controller.signal,
      limits: { ...LIMITS, streams: 1 },
      onProgress: progress => { if (progress.filesDone === 1) controller.abort(); },
    });
    expect(outcome.status).toBe('cancelled');
    expect(outcome.result.verified).toBe(false);
    expect(outcome.result.verifiedRels).toEqual([]);
    expect(outcome.result.verifiedHashes).toEqual({});
    expect(destination.nodes.has('/dest/data')).toBe(false);
  });

  it('does not claim the staged files as verified when one file of a folder copy fails', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a', '/data/b.txt': 'bb' } }, { initial: { '/dest': { kind: 'dir' } }, corruptUpload: ['b.txt'] });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('failed');
    expect(outcome.result.copied).toBe(1);
    expect(outcome.result.verified).toBe(false);
    expect(outcome.result.verifiedRels).toEqual([]);
    expect(outcome.result.verifiedHashes).toEqual({});
    expect(destination.nodes.has('/dest/data')).toBe(false);
  });

  it('does not claim the staged files as verified when the final rename fails', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a', '/data/b.txt': 'bb' } }, {
      initial: { '/dest': { kind: 'dir' } }, fail: { rename: ['.bosun-transfer-job-1'] },
    });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('failed');
    expect(outcome.result.verified).toBe(false);
    expect(outcome.result.verifiedRels).toEqual([]);
    expect(outcome.result.verifiedHashes).toEqual({});
    expect(destination.nodes.has('/dest/data')).toBe(false);
  });

  it('cancels during verification and removes the finished destination file', async () => {
    const gate = deferred();
    const { source, destination } = pair({ initial: { '/data/a.txt': 'payload' }, gates: { hash: gate } }, { initial: { '/dest': { kind: 'dir' } } });
    const controller = new AbortController();
    const promise = run(source, destination, {}, { signal: controller.signal });
    await waitFor(() => source.calls.hash === 1 || destination.calls.hash === 1);
    controller.abort();
    gate.resolve();
    const outcome = await promise;
    expect(outcome.status).toBe('cancelled');
    expect(destination.nodes.has('/dest/a.txt')).toBe(false);
    expect(file(source, '/data/a.txt')).toBe('payload');
  });

  it('finishes a verified delete when cancellation arrives during the delete step', async () => {
    const gate = deferred();
    const { source, destination } = pair({ initial: { '/data/a.txt': 'payload' }, gates: { deleteVerified: gate } }, { initial: { '/dest': { kind: 'dir' } } });
    const controller = new AbortController();
    const promise = run(source, destination, { mode: 'move' }, { signal: controller.signal });
    await waitFor(() => source.calls.deleteVerified === 1);
    controller.abort();
    gate.resolve();
    const outcome = await promise;
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.sourceKept).toBe(false);
    expect(source.nodes.has('/data/a.txt')).toBe(false);
  });

  it('keeps a source file whose content changed after verification, even with the same size and modified time', async () => {
    const gate = deferred();
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'aaaa' }, gates: { deleteVerified: gate } },
      { initial: { '/dest': { kind: 'dir' } } },
    );
    const promise = run(source, destination, { mode: 'move', from: { serverId: 'source', path: '/data/a.txt' } });
    await waitFor(() => source.calls.deleteVerified === 1);
    const node = source.nodes.get('/data/a.txt')!;
    node.data = Buffer.from('bbbb');
    gate.resolve();
    const outcome = await promise;
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.deleteSkipped).toEqual([{ rel: '', reason: 'changed since the copy' }]);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(source.deletes[0].files[0].sha256).toBe(createHash('sha256').update('aaaa').digest('hex'));
  });

  it('the fake delete refuses a file without a content hash', async () => {
    const source = new FakePort({ initial: { '/data/a.txt': 'a' } });
    const result = await source.deleteVerified('/data', [{ rel: 'a.txt', size: 1, modified: 1000 }], []);
    expect(result.skipped).toEqual([{ rel: 'a.txt', reason: 'no content hash' }]);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
  });

  it('ends failed with exact lists when deleteVerified only partly succeeds', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a', '/data/b.txt': 'bb' }, deletePartialFail: ['a.txt'] }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.deleteFailed).toEqual([{ rel: 'a.txt', reason: 'permission denied' }]);
    expect(outcome.result.sourceKept).toBe(true);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(source.nodes.has('/data/b.txt')).toBe(false);
    expect(source.nodes.has('/data')).toBe(true);
    expect(file(destination, '/dest/data/a.txt')).toBe('a');
    expect(file(destination, '/dest/data/b.txt')).toBe('bb');
  });

  it('skips a link, copies the files, and keeps the source folder', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a', '/data/link': { kind: 'link', target: '/etc/passwd' } } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.skipped.some(s => s.rel === 'link' && s.reason.includes('symbolic link'))).toBe(true);
    expect(outcome.result.sourceKept).toBe(true);
    expect(source.nodes.get('/data/link')?.kind).toBe('link');
    expect(source.nodes.has('/data/a.txt')).toBe(false);
    expect(source.nodes.has('/data')).toBe(true);
    expect(destination.nodes.has('/dest/data/link')).toBe(false);
  });


  it('removes a staging file that failed after its upload when the connection drops', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } }, fatal: { hash: ['a.txt'] } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.sourceKept).toBe(true);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
    expect(Array.from(destination.nodes.keys()).filter(key => key.includes('.bosun-transfer-'))).toEqual([]);
  });

  it('refuses a whole folder move over an existing file with overwrite, before staging anything', async () => {
    const { source, destination } = pair(
      { initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/data': 'a file' } },
    );
    const outcome = await run(source, destination, { mode: 'move', conflict: 'overwrite' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.failed[0].reason).toContain('the destination already has a file named "data"');
    expect(outcome.result.failed[0].reason).toContain('never replaced in place');
    expect(destination.calls.mkdir).toBe(0);
    expect(source.calls.openDownload).toBe(0);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
  });

  it('refuses a whole folder move to an existing folder with overwrite', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' }, '/dest/data': { kind: 'dir' }, '/dest/data/old.txt': 'old' } });
    const outcome = await run(source, destination, { conflict: 'overwrite' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.failed.some(f => f.reason.includes('never replaced in place'))).toBe(true);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
  });

  it('skips an existing destination name with the skip policy', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' }, '/dest/data': { kind: 'dir' } } });
    const outcome = await run(source, destination, { conflict: 'skip' });
    expect(outcome.status).toBe('done');
    expect(outcome.result.copied).toBe(0);
    expect(outcome.result.skipped.some(s => s.reason.includes('already has'))).toBe(true);
    expect(source.nodes.has('/data/a.txt')).toBe(true);
  });

  it('renames only an existing destination name with the rename policy', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' }, '/dest/data': { kind: 'dir' } } });
    const outcome = await run(source, destination, { conflict: 'rename' });
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(file(destination, '/dest/data (1)/a.txt')).toBe('a');
  });

  it('overwrites an existing single file only with the overwrite policy', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'new' } }, { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'old' } });
    const outcome = await run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('done');
    expect(file(destination, '/dest/a.txt')).toBe('new');
    expect(tempFiles(destination)).toEqual([]);
    expect(file(source, '/data/a.txt')).toBe('new');
    expect(destination.nodes.get('/dest/a.txt')!.modified).toBe(1000);
  });

  it('moves over an existing destination file and deletes the source only after the new copy verified', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'new' } }, { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'old' } });
    const outcome = await run(source, destination, { mode: 'move', conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.moved).toBe(1);
    expect(outcome.result.sourceKept).toBe(false);
    expect(file(destination, '/dest/a.txt')).toBe('new');
    expect(destination.nodes.get('/dest/a.txt')!.modified).toBe(1000);
    expect(source.nodes.has('/data/a.txt')).toBe(false);
    expect(tempFiles(destination)).toEqual([]);
    expect(destination.renames.length).toBe(1);
    expect(destination.renames[0].to).toBe('/dest/a.txt');
    expect(destination.renames[0].from).toContain('/.bosun-transfer-');
  });

  it('keeps the original destination file when a cancel arrives while the upload is being opened', async () => {
    const gate = deferred();
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'new bytes' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'original' }, gates: { openUpload: gate } },
    );
    const controller = new AbortController();
    const promise = run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } }, { signal: controller.signal });
    await waitFor(() => destination.calls.openUpload === 1);
    controller.abort();
    gate.resolve();
    const outcome = await promise;
    expect(outcome.status).toBe('cancelled');
    expect(file(destination, '/dest/a.txt')).toBe('original');
    expect(file(source, '/data/a.txt')).toBe('new bytes');
    expect(tempFiles(destination)).toEqual([]);
  });

  it('keeps the original destination file when the connection is lost while the upload is being opened', async () => {
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'new bytes' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'original' }, fatal: { upload: true } },
    );
    const outcome = await run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('failed');
    expect(file(destination, '/dest/a.txt')).toBe('original');
    expect(file(source, '/data/a.txt')).toBe('new bytes');
    expect(tempFiles(destination)).toEqual([]);
  });

  it('keeps the original destination file when the overwrite does not verify', async () => {
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'new bytes' }, changeSourceAfterDownload: ['/data/a.txt'] },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'original' } },
    );
    const outcome = await run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.verified).toBe(false);
    expect(outcome.result.failed.some(f => f.reason.includes('source changed during the copy'))).toBe(true);
    expect(file(destination, '/dest/a.txt')).toBe('original');
    expect(tempFiles(destination)).toEqual([]);
  });

  it('keeps the original destination file when the overwrite upload breaks mid-file', async () => {
    const { source, destination } = pair(
      { initial: { '/data/a.txt': '0123456789' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'original' }, fail: { upload: true } },
    );
    const outcome = await run(source, destination, { mode: 'move', conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('failed');
    expect(file(destination, '/dest/a.txt')).toBe('original');
    expect(file(source, '/data/a.txt')).toBe('0123456789');
    expect(tempFiles(destination)).toEqual([]);
  });

  it('does not remove a destination file this job did not create', async () => {
    // The target appeared after the preflight, so the upload skipped it; the engine must not delete it.
    const gate = deferred();
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'new bytes' } },
      { initial: { '/dest': { kind: 'dir' } }, gates: { openUpload: gate } },
    );
    const promise = run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    await waitFor(() => destination.calls.openUpload === 1);
    destination.addFile('/dest/a.txt', 'someone else');
    gate.resolve();
    const outcome = await promise;
    expect(outcome.status).toBe('failed');
    expect(file(destination, '/dest/a.txt')).toBe('someone else');
  });

  it('keeps the source when a move overwrites the same file through two server entries', async () => {
    const source = new FakePort({ serverId: 'a', initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'same bytes' } });
    const destination = new FakePort({ serverId: 'b', store: source.nodes });
    const outcome = await runTransferEngine({
      jobId: 'job-1',
      request: request({
        mode: 'move', conflict: 'overwrite',
        from: { serverId: 'a', path: '/data/a.txt' }, to: { serverId: 'b', dir: '/data' },
      }),
      source, destination, limits: LIMITS,
    });
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.moved).toBe(0);
    expect(file(destination, '/data/a.txt')).toBe('same bytes');
    expect(destination.calls.deleteVerified).toBe(0);
    expect(tempFiles(destination)).toEqual([]);
  });

  it('keeps the source when the same server is both sides of an overwrite move', async () => {
    const port = new FakePort({ serverId: 'one', initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'same bytes' } });
    const outcome = await runTransferEngine({
      jobId: 'job-1',
      request: request({
        mode: 'move', conflict: 'overwrite',
        from: { serverId: 'one', path: '/data/a.txt' }, to: { serverId: 'one', dir: '/data' },
      }),
      source: port, destination: port, limits: LIMITS,
    });
    expect(outcome.status).toBe('done');
    expect(outcome.result.sourceKept).toBe(true);
    expect(file(port, '/data/a.txt')).toBe('same bytes');
    expect(port.calls.deleteVerified).toBe(0);
  });

  it('keeps the source when it cannot tell whether the storage is shared', async () => {
    // The source port cannot answer the "is the temporary file beside the source?" stat. Not knowing is not proof of
    // two filesystems, so the move keeps the source instead of guessing.
    const source = new FakePort({ serverId: 'a', initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'same bytes' }, fail: { stat: true } });
    const destination = new FakePort({ serverId: 'b', store: source.nodes });
    const outcome = await runTransferEngine({
      jobId: 'job-1',
      request: request({
        mode: 'move', conflict: 'overwrite',
        from: { serverId: 'a', path: '/data/a.txt' }, to: { serverId: 'b', dir: '/data' },
      }),
      source, destination, limits: LIMITS,
    });
    expect(outcome.status).toBe('done');
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.warnings.join(' ')).toContain('could not check whether the source and the destination are the same file');
    expect(file(source, '/data/a.txt')).toBe('same bytes');
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('finishes the commit when a cancel arrives during the rename, so a replaced target is never called cancelled', async () => {
    const gate = deferred();
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'new bytes' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'original' }, gates: { rename: gate } },
    );
    const controller = new AbortController();
    const promise = run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } }, { signal: controller.signal });
    await waitFor(() => destination.calls.rename === 1);
    controller.abort();
    gate.resolve();
    const outcome = await promise;
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(file(destination, '/dest/a.txt')).toBe('new bytes');
    expect(tempFiles(destination)).toEqual([]);
  });

  it('keeps the source when a move is cancelled during the rename, and finishes instead of reporting cancelled', async () => {
    const gate = deferred();
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'new bytes' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'original' }, gates: { rename: gate } },
    );
    const controller = new AbortController();
    const promise = run(source, destination, { mode: 'move', conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } }, { signal: controller.signal });
    await waitFor(() => destination.calls.rename === 1);
    controller.abort();
    gate.resolve();
    const outcome = await promise;
    expect(outcome.status).toBe('done');
    expect(outcome.result.sourceKept).toBe(true);
    expect(file(destination, '/dest/a.txt')).toBe('new bytes');
    expect(file(source, '/data/a.txt')).toBe('new bytes');
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('treats a rename that reported an error but replaced the target as committed', async () => {
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'new bytes' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'original' }, renameAfterApplyError: true },
    );
    const outcome = await run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('done');
    expect(outcome.result.verified).toBe(true);
    expect(file(destination, '/dest/a.txt')).toBe('new bytes');
    expect(outcome.result.warnings.join(' ')).toContain('the rename reported an error, but the verified copy is in place');
    expect(tempFiles(destination)).toEqual([]);
  });

  it('removes the temporary upload when a failed rename finds the target already holds the verified bytes', async () => {
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'same bytes' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'same bytes' }, fail: { rename: true } },
    );
    const outcome = await run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('done');
    expect(outcome.result.warnings.join(' ')).toContain('the rename reported an error, but the verified copy is in place');
    expect(tempFiles(destination)).toEqual([]);
    expect(destination.deletes).toEqual([
      { base: expect.stringContaining('/.bosun-transfer-'), files: [expect.objectContaining({ rel: '', size: 10 })], dirs: [] },
    ]);
    expect(file(destination, '/dest/a.txt')).toBe('same bytes');
  });

  it('warns but stays done when the leftover temporary upload cannot be removed', async () => {
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'same bytes' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': 'same bytes' }, fail: { rename: true, delete: true } },
    );
    const outcome = await run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('done');
    expect(outcome.result.warnings.join(' ')).toContain('the leftover temporary upload could not be removed');
    expect(tempFiles(destination)).toHaveLength(1);
  });

  it('refuses an overwrite whose target is a link before any byte', async () => {
    const { source, destination } = pair(
      { initial: { '/data/a.txt': 'new bytes' } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': { kind: 'link', target: '/elsewhere' } } },
    );
    const outcome = await run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.failed[0].reason).toContain('a link');
    expect(source.calls.openDownload).toBe(0);
    expect(destination.calls.openUpload).toBe(0);
    expect(destination.nodes.get('/dest/a.txt')!.kind).toBe('link');
  });

  it('refuses an overwrite whose target is a folder or a special file before any byte', async () => {
    for (const initial of [{ kind: 'dir' as const }, { kind: 'other' as const }]) {
      const { source, destination } = pair(
        { initial: { '/data/a.txt': 'new bytes' } },
        { initial: { '/dest': { kind: 'dir' as const }, '/dest/a.txt': initial } },
      );
      const outcome = await run(source, destination, { conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
      expect(outcome.status, initial.kind).toBe('failed');
      expect(source.calls.openDownload, initial.kind).toBe(0);
      expect(destination.calls.openUpload, initial.kind).toBe(0);
    }
  });

  it('leaves the source modified time on the target, never a placeholder', async () => {
    const sourceModified = 1_700_000_000;
    const { source, destination } = pair(
      { initial: { '/data/a.txt': { kind: 'file', data: 'new', modified: sourceModified } } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': { kind: 'file', data: 'old', modified: 5 } } },
    );
    const outcome = await run(source, destination, { mode: 'move', conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('done');
    expect(destination.nodes.get('/dest/a.txt')!.modified).toBe(sourceModified);
    expect([1, 2]).not.toContain(destination.nodes.get('/dest/a.txt')!.modified);
  });

  it('leaves no placeholder modified time when the destination cannot set one', async () => {
    const { source, destination } = pair(
      { initial: { '/data/a.txt': { kind: 'file', data: 'new', modified: 1_700_000_000 } } },
      { initial: { '/dest': { kind: 'dir' }, '/dest/a.txt': { kind: 'file', data: 'old', modified: 5 } }, noSetMtime: true },
    );
    const outcome = await run(source, destination, { mode: 'move', conflict: 'overwrite', from: { serverId: 'source', path: '/data/a.txt' } });
    expect(outcome.status).toBe('done');
    expect(outcome.result.mtimeNotPreserved).toContain('a.txt');
    expect([1, 2]).not.toContain(destination.nodes.get('/dest/a.txt')!.modified);
  });

  it('lists Windows reserved names, trailing dots and case collisions before any byte', async () => {
    const { source, destination } = pair({
      initial: { '/data': { kind: 'dir' }, '/data/CON.txt': 'x', '/data/name.': 'y', '/data/A.txt': 'a', '/data/a.txt': 'b' },
    }, { initial: { '/dest': { kind: 'dir' } }, family: 'powershell' });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('failed');
    expect(outcome.result.copied).toBe(0);
    expect(source.calls.openDownload).toBe(0);
    expect(destination.calls.openUpload).toBe(0);
    const text = outcome.result.failed.map(f => f.reason).join(' | ');
    expect(text).toContain('reserved name "CON"');
    expect(text).toContain('ends with a dot');
    expect(text).toContain('differ only by case');
  });

  it('maps rel paths to a Windows destination separator', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/sub/a.txt': 'a' } }, { initial: { 'C:\\dest': { kind: 'dir' } }, family: 'powershell', platform: 'windows' });
    const outcome = await run(source, destination, { to: { serverId: 'destination', dir: 'C:\\dest' } });
    expect(outcome.status).toBe('done');
    expect(destination.nodes.has('C:/dest/data/sub/a.txt')).toBe(true);
    expect(file(destination, 'C:/dest/data/sub/a.txt')).toBe('a');
  });

  it('refuses over the file, byte and per-file limits', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': '12345', '/data/b.txt': '12345' } }, { initial: { '/dest': { kind: 'dir' } } });
    const byFiles = await run(source, destination, {}, { limits: { ...LIMITS, maxFiles: 1 } });
    expect(byFiles.status).toBe('failed');
    expect(byFiles.result.failed.some(f => f.reason.includes('file limit'))).toBe(true);
    const byBytes = await run(source, destination, {}, { limits: { ...LIMITS, maxBytes: 5 } });
    expect(byBytes.result.failed.some(f => f.reason.includes('byte limit'))).toBe(true);
    const byFile = await run(source, destination, {}, { limits: { ...LIMITS, maxFileBytes: 3 } });
    expect(byFile.result.failed.some(f => f.reason.includes('per-file limit'))).toBe(true);
  });

  it('refuses a truncated source listing', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'a' }, truncated: true }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('failed');
    expect(outcome.result.failed.some(f => f.reason.includes('cut short'))).toBe(true);
  });


  it('keeps the source when the source cannot be opened (permission denied)', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'a' }, fail: { download: ['/data/a.txt'] } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.failed.some(f => f.reason.includes('could not be opened'))).toBe(true);
    expect(source.calls.deleteVerified).toBe(0);
    expect(destination.nodes.has('/dest/a.txt')).toBe(false);
  });

  it('keeps the source when the destination refuses the upload (permission denied)', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } }, fail: { upload: ['a.txt'] } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.failed.some(f => f.reason.includes('could not be opened'))).toBe(true);
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('stops the whole job on a lost connection and keeps the source', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'a' }, fatal: { download: ['/data/a.txt'] } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move' });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.failed.some(f => f.reason.includes('SSH connection was lost'))).toBe(true);
    expect(source.calls.deleteVerified).toBe(0);
    expect(destination.nodes.has('/dest/a.txt')).toBe(false);
  });

  it('refuses a symbolic link as the source root', async () => {
    const { source, destination } = pair({ initial: { '/data/link': { kind: 'link', target: '/etc/passwd' } } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { from: { serverId: 'source', path: '/data/link' } });
    expect(outcome.status).toBe('failed');
    expect(outcome.result.failed.some(f => f.reason.includes('symbolic link'))).toBe(true);
    expect(destination.calls.openUpload).toBe(0);
  });


  it('refuses a destination root path over the limit', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } }, maxPathLength: 9 });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('failed');
    expect(outcome.result.failed.some(f => f.reason.includes('destination folder name makes the path'))).toBe(true);
  });

  it('refuses a destination path over the host limit, including the root name', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } }, maxPathLength: 12 });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('failed');
    expect(outcome.result.failed.some(f => f.reason.includes('over the 12 limit'))).toBe(true);
    expect(source.calls.openDownload).toBe(0);
  });

  it('records a destination that fills up mid-transfer and keeps the source', async () => {
    const gate = deferred();
    const { source, destination } = pair({ initial: { '/data/a.txt': '0123456789' } }, { initial: { '/dest': { kind: 'dir' } }, free: 1000, gates: { openUpload: gate } });
    const promise = run(source, destination, { mode: 'move' });
    await waitFor(() => destination.calls.openUpload === 1);
    destination.setOptions({ free: 0 });
    gate.resolve();
    const outcome = await promise;
    expect(outcome.status).toBe('failed');
    expect(outcome.result.sourceKept).toBe(true);
    expect(outcome.result.failed.some(f => f.reason.includes('no space left'))).toBe(true);
    expect(source.calls.deleteVerified).toBe(0);
    expect(destination.nodes.has('/dest/a.txt')).toBe(false);
  });

  it('records mtimeNotPreserved when the destination cannot set a modified time', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } }, noSetMtime: true });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('done');
    expect(outcome.result.mtimeNotPreservedCount).toBe(1);
    expect(outcome.result.mtimeNotPreserved).toEqual(['a.txt']);
    // The job row keeps this message: a copy that kept the bytes but not the times has to say so.
    expect(outcome.message).toContain('modified times were not preserved for 1 file');
  });

  it('says nothing about modified times when the destination set them all', async () => {
    const { source, destination } = pair({ initial: { '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('done');
    expect(outcome.result.mtimeNotPreservedCount).toBe(0);
    expect(destination.calls.setMtime).toBe(1);
    expect(outcome.message).not.toContain('modified times');
  });

  it('refuses a source listing that names the same item twice, before writing anything', async () => {
    // A Windows tree that emitted a folder twice made every folder transfer fail at the second mkdir; the engine must
    // refuse the listing itself instead of creating the same folder twice.
    const { source, destination } = pair(
      {
        initial: { '/data': { kind: 'dir' }, '/data/sub': { kind: 'dir' }, '/data/sub/a.txt': 'a' },
        extraEntries: [{ rel: 'sub', kind: 'dir', size: 0, modified: 0 }],
      },
      { initial: { '/dest': { kind: 'dir' } } },
    );
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('the source listing contains the same item twice: sub');
    expect(destination.calls.mkdir).toBe(0);
    expect(destination.calls.openUpload).toBe(0);
    expect(destination.nodes.has('/dest/data')).toBe(false);
  });

  it('folds case when the destination ignores it, so two names that differ only in case are refused', async () => {
    const { source, destination } = pair(
      {
        initial: { '/data': { kind: 'dir' }, '/data/sub': { kind: 'dir' }, '/data/sub/a.txt': 'a' },
        extraEntries: [{ rel: 'SUB', kind: 'dir', size: 0, modified: 0 }],
      },
      { family: 'powershell', caseInsensitive: true, initial: { 'C:\\dest': { kind: 'dir' } } },
    );
    const outcome = await run(source, destination, { to: { serverId: 'destination', dir: 'C:\\dest' } });
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('the source listing contains the same item twice: SUB');
    expect(destination.calls.mkdir).toBe(0);
  });

  it('refuses a move whose source is the allowed folder itself', async () => {
    // Live, moving the jail root copied every file, deleted every file, and left only the root folder behind.
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move', from: { serverId: 'source', path: '/data', jail: '/data' } });
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('the source is the allowed folder itself');
    expect(source.calls.tree).toBe(0);
    expect(destination.calls.mkdir).toBe(0);
    expect(destination.calls.openUpload).toBe(0);
    expect(source.calls.deleteVerified).toBe(0);
    expect(file(source, '/data/a.txt')).toBe('a');
  });

  it('refuses a move of the allowed folder written with a trailing separator', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move', from: { serverId: 'source', path: '/data/', jail: '/data' } });
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('the source is the allowed folder itself');
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('refuses a move of the allowed folder on a host that ignores case', async () => {
    const source = new FakePort({ serverId: 'source', family: 'powershell', caseInsensitive: true, initial: { 'C:\\data': { kind: 'dir' }, 'C:\\data/a.txt': 'a' } });
    const destination = new FakePort({ serverId: 'destination', family: 'powershell', caseInsensitive: true, initial: { 'C:\\dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, {
      mode: 'move',
      from: { serverId: 'source', path: 'C:\\Data', jail: 'c:\\data' },
      to: { serverId: 'destination', dir: 'C:\\dest' },
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('the source is the allowed folder itself');
    expect(source.calls.deleteVerified).toBe(0);
  });

  it('refuses a move of a filesystem root even when no jail is given', async () => {
    const { source, destination } = pair({ initial: { '/': { kind: 'dir' }, '/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'move', from: { serverId: 'source', path: '/' } });
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('the source is the allowed folder itself');
  });

  it('still copies the allowed folder itself, because a copy deletes nothing', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { mode: 'copy', from: { serverId: 'source', path: '/data', jail: '/data' } });
    expect(outcome.status).toBe('done');
    expect(file(destination, '/dest/data/a.txt')).toBe('a');
  });

  it('names the staging folder on the job as soon as it is created, and forgets it once the copy lands', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } } });
    const snapshots: TransferResult[] = [];
    const outcome = await run(source, destination, {}, { onResult: result => snapshots.push(structuredClone(result)) });
    expect(outcome.status).toBe('done');
    const staging = '/dest/.bosun-transfer-job-1';
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    expect(snapshots[0].leftovers).toEqual([{ serverId: 'destination', path: staging, reason: expect.stringContaining('staging folder') }]);
    expect(outcome.result.leftovers).toEqual([]);
    expect(destination.nodes.has(staging)).toBe(false);
  });

  it('keeps the staging folder in the result when its cleanup could not remove every item', async () => {
    const { source, destination } = pair(
      { initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'aaa', '/data/b.txt': 'bbb' } },
      { initial: { '/dest': { kind: 'dir' } }, corruptUpload: ['a.txt'], deletePartialFail: ['a.txt'] },
    );
    const outcome = await run(source, destination);
    const staging = '/dest/.bosun-transfer-job-1';
    expect(outcome.status).toBe('failed');
    expect(outcome.result.leftovers).toEqual([
      { serverId: 'destination', path: staging, reason: '2 items could not be removed from the staging folder' },
    ]);
    expect(outcome.result.warnings.some(warning => warning.includes('the staging folder was not fully removed'))).toBe(true);
    expect(destination.nodes.get(`${staging}/a.txt`)?.kind).toBe('file');
  });

  it('keeps the staging folder in the result when the delete itself fails', async () => {
    const { source, destination } = pair(
      { initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'aaa' } },
      { initial: { '/dest': { kind: 'dir' } }, corruptUpload: ['a.txt'], fail: { delete: true } },
    );
    const outcome = await run(source, destination);
    const staging = '/dest/.bosun-transfer-job-1';
    expect(outcome.status).toBe('failed');
    expect(outcome.result.leftovers).toEqual([
      { serverId: 'destination', path: staging, reason: 'the staging folder could not be removed: delete failed' },
    ]);
    expect(outcome.result.warnings.some(warning => warning.includes('the staging folder could not be removed'))).toBe(true);
  });

  it('leaves no leftover when a copy of a folder fails before the staging folder exists', async () => {
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/a.txt': 'a' } }, { initial: { '/dest': { kind: 'dir' } }, fail: { mkdir: ['/dest/.bosun-transfer-job-1'] } });
    const outcome = await run(source, destination);
    expect(outcome.status).toBe('failed');
    expect(outcome.result.leftovers).toEqual([]);
  });

  it('copies a folder that really is empty', async () => {
    // An empty folder is a legal transfer; only a failure must never look like one.
    const { source, destination } = pair({ initial: { '/data': { kind: 'dir' }, '/data/empty': { kind: 'dir' } } }, { initial: { '/dest': { kind: 'dir' } } });
    const outcome = await run(source, destination, { from: { serverId: 'source', path: '/data/empty' } });
    expect(outcome.status).toBe('done');
    expect(outcome.result.filesTotal).toBe(0);
    expect(outcome.message).toContain('Copied and verified 0 files');
    expect(destination.nodes.get('/dest/empty')?.kind).toBe('dir');
  });
});
