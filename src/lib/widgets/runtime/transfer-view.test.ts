import { describe, expect, it } from 'vitest';
import {
  apiErrorMessage, deleteSourceBody, deleteSourceOutcome, deleteSourcePlan, deleteSourceRetry, deleteTrouble,
  destinationPathProblem, initialDestinationDir, isActiveTransfer, knownSelectionBytes, MOVE_SAFETY_TEXT,
  transferDestinations, transferProgressView, transferResultCard, transferSelectionProblem, transferSpeed,
  transferSummary, type TransferView,
} from './transfer-view';
import type { FileItem } from './files';
import type { TransferResult } from '@/lib/transfer/types';

function job(overrides: Partial<TransferView> = {}): TransferView {
  return {
    id: 'job-1',
    ownerUserId: 'u1',
    from: { serverId: 's1', path: '/srv/data' },
    to: { serverId: 's2', dir: '/backups' },
    mode: 'copy',
    conflict: 'skip',
    preserveMtime: true,
    status: 'running',
    phase: 'running',
    progress: { filesDone: 1, filesTotal: 4, bytesDone: 10, bytesTotal: 40, current: 'a.txt' },
    message: null,
    result: null,
    cancelRequested: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    finishedAt: null,
    deleteSourceAvailable: false,
    ...overrides,
  };
}

function result(overrides: Partial<TransferResult> = {}): Omit<TransferResult, 'verifiedHashes'> {
  return {
    verified: true,
    copied: 4,
    moved: 0,
    deleted: [],
    verifiedRels: ['a.txt', 'b.txt', 'c.txt', 'd.txt'],
    skipped: [],
    failed: [],
    sourceKept: true,
    sourceRoot: '/srv/data',
    destinationRoot: '/backups/data',
    bytesCopied: 4096,
    filesTotal: 4,
    bytesTotal: 4096,
    mtimeNotPreserved: [],
    mtimeNotPreservedCount: 0,
    deleteSkipped: [],
    deleteFailed: [],
    warnings: [],
    reason: 'done',
    ...overrides,
  };
}

const file = (name: string, extra: Partial<FileItem> = {}): FileItem => ({ name, kind: 'file', size: 1024, ...extra });

describe('transferDestinations', () => {
  it('keeps one entry per writable server, names it, and leaves out the source and unwritable servers', () => {
    const out = transferDestinations([
      { id: 'w1', server_id: 's2', server_name: 'Backup' },
      { id: 'w2', server_id: 's2', server_name: 'Backup' },
      { id: 'w3', server_id: 's3', server_name: 'Archive' },
      { id: 'w4', server_id: 's1', server_name: 'Source' },
      { id: 'w5', server_id: 's4', server_name: null },
    ], { sourceServerId: 's1', canWrite: id => id !== 's3' });
    expect(out).toEqual([
      { serverId: 's2', name: 'Backup', instanceId: 'w1' },
      { serverId: 's4', name: 'Server s4', instanceId: 'w5' },
    ]);
  });
});

describe('transferSelectionProblem', () => {
  it('asks for a selection first', () => {
    expect(transferSelectionProblem([])).toBe('Choose at least one file or folder first.');
  });

  it('refuses links, special files and names that are not valid UTF-8', () => {
    expect(transferSelectionProblem([file('a'), { name: 'link', kind: 'link', target: 'a' }])).toContain('Links and junctions are not copied');
    expect(transferSelectionProblem([{ name: 'dev', kind: 'other' }])).toContain('Special files');
    expect(transferSelectionProblem([file('x', { invalid: true })])).toContain('not valid UTF-8');
  });

  it('accepts ordinary files and folders', () => {
    expect(transferSelectionProblem([file('a'), { name: 'dir', kind: 'dir' }])).toBeNull();
  });

  it('refuses more items than the create route may start in a minute', () => {
    expect(transferSelectionProblem(Array.from({ length: 21 }, (_, i) => file(`f${i}`)))).toContain('at most 20 items');
  });
});

describe('the confirmation summary', () => {
  it('counts files and folders, sums known bytes and names the move safety rule exactly', () => {
    const summary = transferSummary({
      mode: 'move', items: [file('a', { size: 2048 }), { name: 'b', kind: 'file' }, { name: 'dir', kind: 'dir' }],
      sourcePath: '/srv/data', destination: { serverId: 's2', name: 'Backup' }, dir: '/backups',
      conflict: 'rename', preserveMtime: true,
    });
    expect(summary.files).toBe(2);
    expect(summary.folders).toBe(1);
    expect(summary.knownBytes).toBe(2048);
    expect(summary.title).toBe('Move 3 items to another server?');
    expect(summary.lines.join('\n')).toContain('Known file size 2.0 KB; folders are measured during the transfer.');
    expect(summary.lines.join('\n')).toContain('copied under a different name');
    expect(summary.lines.join('\n')).toContain('Folders are never replaced in place');
    expect(summary.lines).toContain(MOVE_SAFETY_TEXT);
    expect(MOVE_SAFETY_TEXT).toBe('The original is deleted only after every file is verified by content; if anything is in doubt the original stays.');
  });

  it('says when the size is not known and never promises a deletion for a copy', () => {
    const summary = transferSummary({
      mode: 'copy', items: [{ name: 'dir', kind: 'dir' }], sourcePath: '/srv', destination: { serverId: 's2', name: 'B' },
      dir: '/b', conflict: 'skip', preserveMtime: false,
    });
    expect(summary.lines.join('\n')).toContain('The size is not known');
    expect(summary.lines.join('\n')).toContain('Modified times are not preserved.');
    expect(summary.lines.join('\n')).not.toContain('deleted only after every file is verified');
  });
});

describe('destination paths', () => {
  it('accepts POSIX and Windows folders but not the drive list', () => {
    expect(destinationPathProblem('/backups')).toBeNull();
    expect(destinationPathProblem('C:\\Backups', 'windows')).toBeNull();
    expect(destinationPathProblem('', 'posix')).toBe('Choose a destination folder.');
    expect(destinationPathProblem('C:', 'windows')).toContain('backslash');
    expect(destinationPathProblem('', 'windows')).toBe('Choose a drive and a folder, not the drive list.');
  });

  it('starts at the root on POSIX and the drives view on Windows, or at the jail', () => {
    expect(initialDestinationDir('posix')).toBe('/');
    expect(initialDestinationDir('posix', '/srv/backups')).toBe('/srv/backups');
    expect(initialDestinationDir('windows', 'C:\\Data')).toBe('C:\\Data');
    expect(initialDestinationDir('windows', '/')).toBe('');
    expect(initialDestinationDir('windows')).toBe('');
  });
});

describe('progress', () => {
  it('labels the phase and computes a percentage from bytes', () => {
    const view = transferProgressView(job());
    expect(view.phase).toBe('Copying');
    expect(view.files).toBe('1 of 4 files');
    expect(view.percent).toBe(25);
    expect(view.current).toBe('a.txt');
    expect(isActiveTransfer('deleting')).toBe(true);
    expect(isActiveTransfer('done')).toBe(false);
  });

  it('falls back to files and says when a cancel is being honoured', () => {
    const view = transferProgressView(job({ cancelRequested: true, progress: { filesDone: 2, filesTotal: 4, bytesDone: 0, bytesTotal: 0, current: null } }));
    expect(view.phase).toBe('Cancelling…');
    expect(view.percent).toBe(50);
  });

  it('renders a speed only from two samples', () => {
    expect(transferSpeed(2_000, 1_000)).toBe('2.0 KB/s');
    expect(transferSpeed(0, 1_000)).toBeNull();
    expect(transferSpeed(100, 0)).toBeNull();
  });
});

describe('the result card', () => {
  it('reports a verified copy', () => {
    const card = transferResultCard(job({ status: 'done', phase: 'done', result: result(), deleteSourceAvailable: true }))!;
    expect(card.title).toBe('Copy finished and verified');
    expect(card.tone).toBe('success');
    expect(card.summary[0]).toBe('4 files of 4 files copied and verified by content.');
    expect(card.keptStatement).toBeNull();
    expect(card.deleteSource?.scope).toBe('verified');
  });

  it('reports a move that deleted every source item', () => {
    const card = transferResultCard(job({
      mode: 'move', status: 'done', phase: 'done', deleteSourceAvailable: true,
      result: result({ moved: 4, deleted: ['a.txt', 'b.txt', 'c.txt', 'd.txt', ''], sourceKept: false }),
    }))!;
    expect(card.title).toBe('Move finished');
    expect(card.summary.join('\n')).toContain('4 files deleted from the source after verification');
    expect(card.summary.join('\n')).toContain('The original was removed.');
    expect(card.keptStatement).toBeNull();
    expect(card.deleteSource).toBeNull();
  });

  it('states exactly that the original was kept for a move that kept it', () => {
    const card = transferResultCard(job({
      mode: 'move', status: 'done', phase: 'done', deleteSourceAvailable: true,
      result: result({ moved: 2, deleted: ['a.txt', 'b.txt'], sourceKept: true, deleteFailed: [{ rel: 'c.txt', reason: 'changed since the copy' }] }),
    }))!;
    expect(card.title).toBe('Move finished; the original was kept');
    expect(card.keptStatement).toBe('The original was kept.');
    expect(card.deleteFailed).toEqual([{ rel: 'c.txt', reason: 'changed since the copy' }]);
    expect(card.deleteSource?.items).toEqual(['c.txt', 'd.txt']);
  });

  it('reports a failed verification and keeps the original', () => {
    const card = transferResultCard(job({
      mode: 'move', status: 'failed', phase: 'failed', deleteSourceAvailable: true,
      result: result({ verified: false, copied: 1, verifiedRels: ['a.txt'], failed: [{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }], sourceKept: true }),
    }))!;
    expect(card.title).toBe('Transfer failed');
    expect(card.tone).toBe('error');
    expect(card.summary.join('\n')).toContain('The copy did not pass verification, so the original stays.');
    expect(card.keptStatement).toBe('The original was kept.');
    expect(card.deleteSource?.scope).toBe('all');
    expect(card.deleteSource?.acknowledge).toBe('unverified');
  });

  it('lists skipped items, partial delete failures and warnings', () => {
    const card = transferResultCard(job({
      mode: 'move', status: 'done', phase: 'done', deleteSourceAvailable: true,
      result: result({
        copied: 3, filesTotal: 4, skipped: [{ rel: 'link', reason: 'a link is not copied' }], sourceKept: true,
        deleteSkipped: [{ rel: 'b.txt', reason: 'no content hash' }],
        mtimeNotPreserved: ['c.txt'], mtimeNotPreservedCount: 1,
      }),
    }))!;
    expect(card.skipped).toEqual([{ rel: 'link', reason: 'a link is not copied' }]);
    expect(card.deleteSkipped).toEqual([{ rel: 'b.txt', reason: 'no content hash' }]);
    expect(card.warnings.join('\n')).toContain('modified time could not be preserved');
  });

  it('does not offer an unnamed delete when no source item can be named', () => {
    const card = transferResultCard(job({
      status: 'failed', phase: 'failed', deleteSourceAvailable: true,
      result: result({ verified: false, copied: 0, filesTotal: 3, verifiedRels: [], skipped: [], failed: [], sourceKept: true }),
    }))!;
    expect(card.deleteSource).toBeNull();
  });

  it('never promises a deletion before verification', () => {
    const summary = transferSummary({
      mode: 'move', items: [file('a', { size: 10 })], sourcePath: '/srv/data',
      destination: { serverId: 's2', name: 'Backup' }, dir: '/backups', conflict: 'skip', preserveMtime: true,
    });
    const card = transferResultCard(job({
      mode: 'move', status: 'failed', phase: 'failed', deleteSourceAvailable: true,
      result: result({ verified: false, copied: 1, verifiedRels: ['a'], failed: [{ rel: 'b', reason: 'hash mismatch', stage: 'verify' }], sourceKept: true }),
    }))!;
    const text = [summary.title, ...summary.lines, card.title, ...card.summary, card.keptStatement ?? ''].join(' ');
    expect(text).not.toMatch(/will (?:be )?deleted|deletes? the original|delete the original/i);
    expect(text).toContain('deleted only after every file is verified by content');
  });

  it('reports a cancelled transfer', () => {
    const card = transferResultCard(job({ status: 'cancelled', phase: 'cancelled', deleteSourceAvailable: true, result: result({ copied: 2, verified: false, verifiedRels: ['a.txt', 'b.txt'], sourceKept: true }) }))!;
    expect(card.title).toBe('Transfer cancelled');
    expect(card.tone).toBe('warning');
    expect(card.summary.join('\n')).toContain('The transfer was cancelled');
    expect(card.deleteSource?.scope).toBe('verified');
  });

  it('says where a partial copy was left, with the server name and no automatic deletion', () => {
    const leftovers = [{ serverId: 's2', path: '/backups/.bosun-transfer-job-1', reason: 'the hidden staging folder of a copy that has not finished' }];
    const card = transferResultCard(
      job({
        status: 'failed', phase: 'failed',
        result: result({ verified: false, copied: 1, warnings: ['Bosun restarted before the transfer finished', 'A partial copy was left at /backups/.bosun-transfer-job-1 on s2; it is safe to delete'], leftovers }),
      }),
      serverId => (serverId === 's2' ? 'Backup box' : 'unknown'),
    )!;
    expect(card.leftovers).toEqual(['A partial copy was left at /backups/.bosun-transfer-job-1 on Backup box; it is safe to delete']);
    // The stored sentence (which could only name the id) is replaced by the one that names the server, never repeated.
    expect(card.warnings).toEqual(['Bosun restarted before the transfer finished']);
    expect(card.tone).toBe('error');
    expect(card.deleteSource).toBeNull();
    expect([card.title, ...card.summary, ...card.warnings, ...card.leftovers].join(' ')).not.toMatch(/remov(?:e|ed|ing) it|delete it automatically/i);
  });

  it('names the server id when the caller cannot resolve a name', () => {
    const card = transferResultCard(job({
      status: 'failed',
      result: result({ verified: false, leftovers: [{ serverId: 's2', path: '/backups/.bosun-transfer-job-1', reason: 'cleanup failed' }] }),
    }))!;
    expect(card.leftovers).toEqual(['A partial copy was left at /backups/.bosun-transfer-job-1 on s2; it is safe to delete']);
  });

  it('shows no leftover section for a job that left nothing behind', () => {
    const card = transferResultCard(job({ status: 'done', result: result() }))!;
    expect(card.leftovers).toEqual([]);
    expect(card.tone).toBe('success');
  });

  it('has no card while the job runs', () => {
    expect(transferResultCard(job())).toBeNull();
  });
});

describe('the explicit delete-source plan', () => {
  it('names exactly the verified files that are still there', () => {
    const plan = deleteSourcePlan(job({ status: 'done', result: result({ deleted: ['a.txt'] }), deleteSourceAvailable: true }))!;
    expect(plan.scope).toBe('verified');
    expect(plan.acknowledge).toBeNull();
    expect(plan.items).toEqual(['b.txt', 'c.txt', 'd.txt']);
    expect(plan.title).toBe('Delete 3 verified source files?');
    expect(deleteSourceBody(plan)).toEqual({ confirm: true, scope: 'verified' });
  });

  it('offers the all scope only for a failed verification, with the acknowledgement and a strong warning', () => {
    const plan = deleteSourcePlan(job({
      mode: 'move', status: 'failed', deleteSourceAvailable: true,
      result: result({ verified: false, copied: 1, filesTotal: 3, verifiedRels: ['a.txt'], skipped: [{ rel: 'link', reason: 'a link is not copied' }], failed: [{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }] }),
    }))!;
    expect(plan.scope).toBe('all');
    expect(plan.acknowledge).toBe('unverified');
    expect(plan.warning).toContain('never verified');
    expect(plan.items).toEqual(['a.txt', 'link', 'b.txt']);
    expect(deleteSourceBody(plan)).toEqual({ confirm: true, scope: 'all', acknowledge: 'unverified' });
  });

  it('is never offered while the job runs, without a result, or when nothing verified is left', () => {
    expect(deleteSourcePlan(job({ deleteSourceAvailable: true }))).toBeNull();
    expect(deleteSourcePlan(job({ status: 'done', result: null, deleteSourceAvailable: true }))).toBeNull();
    expect(deleteSourcePlan(job({ status: 'cancelled', result: result({ verified: false, verifiedRels: [], copied: 0 }), deleteSourceAvailable: true }))).toBeNull();
    expect(deleteSourcePlan(job({ status: 'done', result: result({ verified: true, verifiedRels: ['a.txt'], deleted: ['a.txt'] }), deleteSourceAvailable: true }))).toBeNull();
  });

  it('describes what the API answered', () => {
    expect(deleteSourceOutcome({ deleted: ['a'], skipped: [{ rel: 'b', reason: 'changed since the copy' }], failed: [], sourceKept: true }))
      .toBe('Deleted 1 source item. 1 item skipped: b (changed since the copy). The original was kept.');
  });
});

describe('API messages', () => {
  it('shows the API message verbatim', () => {
    expect(apiErrorMessage(409, { error: { message: 'The source deletion has already started' } })).toBe('The source deletion has already started');
    expect(apiErrorMessage(500, { error: 'boom' })).toBe('boom');
    expect(apiErrorMessage(500, null)).toBe('The request failed (HTTP 500).');
  });

  it('sums only known file sizes', () => {
    expect(knownSelectionBytes([file('a', { size: 10 }), { name: 'b', kind: 'dir' }, file('c', { size: 5 })] )).toBe(15);
  });
});

describe('a source delete refused for want of permission', () => {
  const refused = (overrides: Partial<TransferResult> = {}, jobOverrides: Partial<TransferView> = {}) => job({
    mode: 'move', status: 'done', phase: 'done', deleteSourceAvailable: true,
    result: result({
      verifiedRels: ['a.txt', 'b.txt', 'c.txt'],
      moved: 1,
      deleted: ['a.txt', 'sub'],
      sourceKept: true,
      deleteFailed: [
        { rel: 'b.txt', reason: 'cannot delete the item' },
        { rel: 'c.txt', reason: "cannot delete the item: Access to the path 'C:\\Data\\c.txt' is denied." },
      ],
      deleteSkipped: [{ rel: 'link', reason: 'it is now a symbolic link' }],
      ...overrides,
    }),
    ...jobOverrides,
  });

  it('explains the refusal in plain words and counts what was deleted and what remains', () => {
    const trouble = deleteTrouble(refused())!;
    expect(trouble.permissionDenied).toBe(true);
    expect(trouble.deleted).toBe(2);
    expect(trouble.remaining).toBe(2);
    expect(trouble.keptOnPurpose).toBe(1);
    expect(trouble.serviceRefused).toBe(false);
    expect(trouble.message).toContain('does not have permission to remove these items');
    expect(trouble.message).toContain('they may belong to another account, such as the administrator');
    expect(trouble.message).toContain('2 source items deleted; 2 items still there');
    expect(trouble.message).toContain('nothing unverified was deleted');
    expect(trouble.message).toContain('1 item were also left in place on purpose');
    expect(trouble.technical.map(item => item.rel)).toEqual(['b.txt', 'c.txt']);
  });

  it('says plainly that the admin account was refused too, and stops offering the same retry', () => {
    const refusedByAdmin = refused({
      manualDelete: {
        scope: 'verified', account: 'service', deleted: [], skipped: [],
        failed: [{ rel: 'b.txt', reason: 'permission denied' }, { rel: 'c.txt', reason: 'permission denied' }],
        serviceFailed: ['b.txt', 'c.txt'], at: 1,
      },
    });
    const trouble = deleteTrouble(refusedByAdmin)!;
    expect(trouble.serviceRefused).toBe(true);
    expect(trouble.retryable).toEqual([]);
    expect(trouble.message).toContain('the admin account could not delete these either');
    expect(deleteSourceRetry(refusedByAdmin, true)).toBeNull();
  });

  it('keeps the retry offer after a partial retry, naming only what the admin account has not tried', () => {
    const partial = refused({
      deleted: ['a.txt'],
      deleteFailed: [
        { rel: 'b.txt', reason: 'permission denied' },
        { rel: 'c.txt', reason: 'permission denied' },
      ],
      manualDelete: {
        scope: 'verified', account: 'service', deleted: [], skipped: [],
        failed: [{ rel: 'b.txt', reason: 'permission denied' }], serviceFailed: ['b.txt'], at: 1,
      },
    });
    const trouble = deleteTrouble(partial)!;
    expect(trouble.serviceRefused).toBe(false);
    expect(trouble.retryable).toEqual(['c.txt']);
    expect(trouble.message).not.toContain('could not delete these either');
    const retry = deleteSourceRetry(partial, true)!;
    expect(retry.plan.scope).toBe('verified');
    expect(retry.plan.items).toEqual(['c.txt']);
  });

  it('treats a remainder that only holds a link or a folder with something in it as not a permission problem', () => {
    const keptOnly = refused({
      deleteFailed: [],
      deleteSkipped: [
        { rel: 'link', reason: 'it is now a symbolic link' },
        { rel: 'sub', reason: 'not empty' },
      ],
    });
    expect(deleteTrouble(keptOnly)).toBeNull();
    expect(deleteSourceRetry(keptOnly, true)).toBeNull();
  });

  it('explains a mixed remainder without claiming every failure was a refusal', () => {
    const mixed = refused({
      deleteFailed: [
        { rel: 'b.txt', reason: 'permission denied' },
        { rel: 'c.txt', reason: 'changed since the copy' },
      ],
    });
    const trouble = deleteTrouble(mixed)!;
    expect(trouble.permissionDenied).toBe(true);
    expect(trouble.message).toContain('could not delete some of these items');
    expect(trouble.message).toContain('the others failed for another reason');
    expect(trouble.technical.map(item => item.rel)).toEqual(['b.txt', 'c.txt']);
    expect(deleteSourceRetry(mixed, true)!.plan.items).toEqual(['b.txt']);
  });

  it('stays silent when nothing was refused for want of permission, or nothing failed', () => {
    expect(deleteTrouble(refused({ deleteFailed: [{ rel: 'b.txt', reason: 'changed since the copy' }] }))).toBeNull();
    expect(deleteTrouble(refused({ deleteFailed: [] }))).toBeNull();
    expect(deleteTrouble(job({ status: 'running', result: result() }))).toBeNull();
    expect(deleteTrouble(job({ status: 'done', result: null }))).toBeNull();
  });

  it('puts the explanation on the result card', () => {
    const card = transferResultCard(refused())!;
    expect(card.deleteTrouble?.permissionDenied).toBe(true);
    expect(card.deleteTrouble?.technical).toHaveLength(2);
  });

  it('offers the admin retry only with the permission, only for the verified scope', () => {
    expect(deleteSourceRetry(refused(), false)).toBeNull();
    const retry = deleteSourceRetry(refused(), true)!;
    expect(retry.title).toBe('This needs the admin account. Retry with it?');
    expect(retry.confirmLabel).toBe('Retry as admin');
    expect(retry.plan.scope).toBe('verified');
    expect(retry.plan.items).toEqual(['b.txt', 'c.txt']);
    // A job whose copy failed verification would use the all scope; the admin retry is never offered for it.
    const unverified = job({
      mode: 'move', status: 'failed', deleteSourceAvailable: true,
      result: result({ verified: false, copied: 1, verifiedRels: ['a.txt'], failed: [{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }], deleteFailed: [{ rel: 'b.txt', reason: 'permission denied' }] }),
    });
    expect(deleteSourceRetry(unverified, true)).toBeNull();
  });

  it('posts account: service only for the admin retry', () => {
    const plan = deleteSourcePlan(refused())!;
    expect(deleteSourceBody(plan)).toEqual({ confirm: true, scope: 'verified' });
    expect(deleteSourceBody(plan, 'widget')).toEqual({ confirm: true, scope: 'verified' });
    expect(deleteSourceBody(plan, 'service')).toEqual({ confirm: true, scope: 'verified', account: 'service' });
  });
});

describe('a stored result that names a deleted item as failed', () => {
  it('does not report it as remaining, so a finished retry shows nothing', () => {
    const stale = job({
      mode: 'move', status: 'done', deleteSourceAvailable: true,
      result: result({
        verifiedRels: ['a.txt', 'b.txt'], deleted: ['a.txt', 'b.txt'], sourceKept: true,
        deleteFailed: [{ rel: 'b.txt', reason: 'permission denied' }],
      }),
    });
    expect(deleteTrouble(stale)).toBeNull();
  });
});

describe('the refusal explanation for the all scope', () => {
  it('does not claim nothing unverified was touched', () => {
    const allScope = job({
      mode: 'copy', status: 'failed', deleteSourceAvailable: true,
      result: result({
        verified: false, copied: 1, verifiedRels: ['a.txt'], failed: [{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }],
        deleteFailed: [{ rel: 'b.txt', reason: 'permission denied' }],
        manualDelete: { scope: 'all', account: 'widget', deleted: [], skipped: [], failed: [{ rel: 'b.txt', reason: 'permission denied' }], at: 1 },
      }),
    });
    const trouble = deleteTrouble(allScope)!;
    expect(trouble.message).not.toContain('nothing unverified was deleted');
    expect(trouble.message).toContain('no folder was removed recursively');
  });
});

describe('the panel title of a job that a retry completed', () => {
  it('does not call a finished move failed, and names the delete that completed it', () => {
    const completed = job({
      mode: 'move', status: 'done', phase: 'done', deleteSourceAvailable: true,
      result: result({
        verifiedRels: ['a.txt', 'b.txt'], deleted: ['a.txt', 'b.txt', ''], moved: 2, sourceKept: false,
        failed: [], deleteFailed: [], deleteSkipped: [], warnings: [],
        manualDelete: { scope: 'verified', account: 'service', deleted: ['b.txt'], skipped: [], failed: [], at: 1 },
      }),
      message: 'Copied and verified 2 files (2 bytes) to /dest/data; the original was deleted with the admin account',
    });
    const card = transferResultCard(completed)!;
    expect(card.title).toBe('Move finished');
    expect(card.title).not.toContain('failed');
    expect(card.tone).toBe('success');
    expect(card.deleteTrouble).toBeNull();
  });
});

describe('a delete that failed as a whole', () => {
  it('explains a permission refusal that only names the source itself, and offers the retry', () => {
    const whole = job({
      mode: 'move', status: 'failed', deleteSourceAvailable: true,
      result: result({
        verifiedRels: ['a.txt', 'b.txt'], deleted: [], sourceKept: true, deleteFailed: [],
        failed: [{ rel: '', reason: 'the source could not be deleted: cannot delete the item: permission denied', stage: 'delete' }],
      }),
    });
    const trouble = deleteTrouble(whole)!;
    expect(trouble.permissionDenied).toBe(true);
    expect(trouble.remaining).toBe(1);
    expect(trouble.technical).toEqual([{ rel: '', reason: 'the source could not be deleted: cannot delete the item: permission denied' }]);
    expect(deleteSourceRetry(whole, true)!.plan.scope).toBe('verified');
  });
});
