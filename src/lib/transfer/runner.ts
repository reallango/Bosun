/**
 * The background transfer runner: it loads the job row, builds the two ports, runs the engine, writes progress to the
 * database and audits both servers. The HTTP request returns as soon as the row exists, so a Cloudflare request timeout
 * never cuts a transfer.
 */
import { AuditActions, logAudit, type AuditLogEntry } from '@/lib/audit/logger';
import { loadTransferLimits } from './limits';
import { newTransferResult, runTransferEngine } from './engine';
import { createFilesTransferPort } from './adapter';
import { isAlreadyGoneReason } from './delete-reasons';
import { ACTIVE_TRANSFER_STATUSES, nodeName, transferStore, type TransferStore } from './store';
import type { DeleteSourceAccount, TransferFileRef, TransferJobRecord, TransferLimits, TransferManifest, TransferPort, TransferProgress, TransferResult } from './types';

export interface TransferRunnerDeps {
  store: TransferStore;
  createPort: (serverId: string) => Promise<TransferPort>;
  audit: (entry: AuditLogEntry) => Promise<void>;
  loadLimits: () => Promise<TransferLimits>;
  now: () => number;
  /** How often progress is written to the database (0 writes every update, for tests). */
  progressMs: number;
}

export interface RunTransferOptions {
  signal?: AbortSignal;
  ip?: string;
  deps?: Partial<TransferRunnerDeps>;
}

const defaults: TransferRunnerDeps = {
  store: transferStore,
  createPort: createFilesTransferPort,
  audit: logAudit,
  loadLimits: loadTransferLimits,
  now: Date.now,
  progressMs: 1500,
};

const g = globalThis as unknown as { __bosunRunningTransfers?: Map<string, AbortController> };
const runningTransfers = g.__bosunRunningTransfers ?? (g.__bosunRunningTransfers = new Map());

function detailsOf(value: Record<string, unknown>): string {
  return JSON.stringify(value).slice(0, 900);
}

async function auditStart(deps: TransferRunnerDeps, record: TransferJobRecord, ip?: string): Promise<void> {
  const details = detailsOf({
    job: record.id, mode: record.mode, conflict: record.conflict,
    from: record.from.serverId, fromPath: record.from.path,
    to: record.to.serverId, toDir: record.to.dir,
  });
  await Promise.all([
    deps.audit({ userId: record.ownerUserId ?? undefined, serverId: record.from.serverId, action: AuditActions.TRANSFER_START, status: 'pending', details, ipAddress: ip }),
    deps.audit({ userId: record.ownerUserId ?? undefined, serverId: record.to.serverId, action: AuditActions.TRANSFER_START, status: 'pending', details, ipAddress: ip }),
  ]);
}

async function auditComplete(deps: TransferRunnerDeps, record: TransferJobRecord, status: 'done' | 'failed' | 'cancelled', result: TransferResult, message: string, ip?: string): Promise<void> {
  const auditStatus = status === 'done' ? 'success' : status === 'cancelled' ? 'cancelled' : 'failure';
  const base = {
    job: record.id, mode: record.mode, verified: result.verified, copied: result.copied, moved: result.moved,
    deleted: result.deleted.slice(0, 200), bytes: result.bytesCopied, filesTotal: result.filesTotal,
    skipped: result.skipped.length, failed: result.failed.length, sourceKept: result.sourceKept, message,
  };
  await Promise.all([
    deps.audit({ userId: record.ownerUserId ?? undefined, serverId: record.from.serverId, action: AuditActions.TRANSFER_COMPLETE, status: auditStatus, details: detailsOf({ ...base, direction: 'source' }), ipAddress: ip }),
    deps.audit({ userId: record.ownerUserId ?? undefined, serverId: record.to.serverId, action: AuditActions.TRANSFER_COMPLETE, status: auditStatus, details: detailsOf({ ...base, direction: 'destination' }), ipAddress: ip }),
  ]);
}

/** Run one transfer to completion. Safe to call once per job; a second call does nothing after `markRunning` fails. */
export async function runTransferJob(id: string, opts: RunTransferOptions = {}): Promise<void> {
  const deps: TransferRunnerDeps = { ...defaults, ...opts.deps };
  const record = await deps.store.get(id);
  if (!record || !ACTIVE_TRANSFER_STATUSES.includes(record.status)) return;
  if (!(await deps.store.markRunning(id, deps.now()))) return;
  try {
    await auditStart(deps, record, opts.ip);
  } catch (err) {
    const result = newTransferResult(record);
    const message = `Failed: could not write the audit entry (${err instanceof Error ? err.message : String(err)})`;
    result.failed.push({ rel: '', reason: message.slice(0, 500), stage: 'copy' });
    await deps.store.finish(id, 'failed', result, message, deps.now()).catch(() => undefined);
    return;
  }

  let source: TransferPort;
  let destination: TransferPort;
  try {
    [source, destination] = await Promise.all([deps.createPort(record.from.serverId), deps.createPort(record.to.serverId)]);
  } catch (err) {
    const result = newTransferResult(record);
    const message = `Failed: ${err instanceof Error ? err.message : String(err)}`;
    result.failed.push({ rel: '', reason: message.slice(0, 500), stage: 'copy' });
    await deps.store.finish(id, 'failed', result, message, deps.now()).catch(() => undefined);
    await auditComplete(deps, record, 'failed', result, message, opts.ip);
    return;
  }

  let limits: TransferLimits;
  try {
    limits = await deps.loadLimits();
  } catch (err) {
    const result = newTransferResult(record);
    const message = `Failed: ${err instanceof Error ? err.message : String(err)}`;
    result.failed.push({ rel: '', reason: message.slice(0, 500), stage: 'copy' });
    await deps.store.finish(id, 'failed', result, message, deps.now()).catch(() => undefined);
    await auditComplete(deps, record, 'failed', result, message, opts.ip);
    return;
  }
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  runningTransfers.set(id, controller);
  // A long copy or delete updates the row at least every few seconds, so the stale-job sweeper never mistakes a live
  // transfer for an interrupted one.
  const heartbeat = setInterval(() => {
    void deps.store.progress(id, lastProgress, deps.now()).then(state => {
      if (currentPhase !== 'deleting' && (state.cancelRequested || !state.stillRunning)) controller.abort();
    }).catch(() => undefined);
  }, Math.max(5000, deps.progressMs));
  heartbeat.unref?.();

  let lastFlush = 0;
  let pending: TransferProgress | null = null;
  let lastProgress: TransferProgress = { filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0, current: null };
  let currentPhase: 'running' | 'verifying' | 'deleting' = 'running';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();

  const flush = async (): Promise<void> => {
    if (!pending) return;
    const value = pending;
    pending = null;
    lastFlush = deps.now();
    try {
      const state = await deps.store.progress(id, value, deps.now());
      if (state.cancelRequested || !state.stillRunning) controller.abort();
    } catch {
      // The database is briefly unavailable; the next flush tries again.
    }
  };
  const queueFlush = (): void => {
    if (deps.progressMs <= 0) {
      chain = chain.then(flush);
      return;
    }
    if (timer) return;
    const delay = Math.max(0, deps.progressMs - (deps.now() - lastFlush));
    timer = setTimeout(() => {
      timer = null;
      chain = chain.then(flush);
    }, delay);
  };

  let outcome: Awaited<ReturnType<typeof runTransferEngine>>;
  try {
    outcome = await runTransferEngine({
      jobId: id,
      request: {
        from: record.from,
        to: record.to,
        mode: record.mode,
        conflict: record.conflict,
        preserveMtime: record.preserveMtime,
      },
      source,
      destination,
      limits,
      signal: controller.signal,
      onProgress: progress => { lastProgress = progress; pending = progress; queueFlush(); },
      onPhase: phase => { currentPhase = phase; void deps.store.setPhase(id, phase, deps.now()).catch(() => undefined); },
      onManifest: manifest => deps.store.setManifest(id, manifest),
      // Store the staging folder as soon as the engine creates it: if this process dies mid-copy, the job row is the only
      // place that still knows where the partial copy is.
      onResult: result => deps.store.setResult(id, result).catch(() => undefined),
    });
  } catch (err) {
    const result = newTransferResult(record);
    const message = `Failed: ${err instanceof Error ? err.message : String(err)}`;
    result.failed.push({ rel: '', reason: message.slice(0, 500), stage: 'copy' });
    outcome = { status: 'failed', result, message };
  } finally {
    if (timer) clearTimeout(timer);
    timer = null;
    clearInterval(heartbeat);
    await chain.catch(() => undefined);
    runningTransfers.delete(id);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }

  await deps.store.finish(id, outcome.status, outcome.result, outcome.message, deps.now()).catch(() => undefined);
  await auditComplete(deps, record, outcome.status, outcome.result, outcome.message, opts.ip);
}

/** Start a job without waiting for it. */
export function startTransfer(id: string, opts: { ip?: string } = {}): void {
  void runTransferJob(id, opts).catch(error => {
    console.error(`[transfer] ${id} failed to run:`, error);
  });
}

export interface CancelResult {
  ok: boolean;
  reason?: 'not-running' | 'too-late';
}

/**
 * Ask a transfer to stop. It is honoured until the source deletion begins; once the delete step has started, cancelling
 * would leave the source half deleted, so the request is refused (`too-late`) and the verified delete finishes.
 */
export async function cancelTransfer(id: string, opts: { deps?: Partial<TransferRunnerDeps>; ip?: string } = {}): Promise<CancelResult> {
  const deps: TransferRunnerDeps = { ...defaults, ...opts.deps };
  const record = await deps.store.get(id);
  if (!record || !ACTIVE_TRANSFER_STATUSES.includes(record.status)) return { ok: false, reason: 'not-running' };
  if (record.status === 'deleting') return { ok: false, reason: 'too-late' };
  const local = runningTransfers.get(id);
  if (local) local.abort();
  const requested = await deps.store.requestCancel(id);
  const ok = !!local || requested;
  if (ok) {
    const details = detailsOf({ job: id, mode: record.mode, from: record.from.serverId, to: record.to.serverId });
    await Promise.all([
      deps.audit({ userId: record.ownerUserId ?? undefined, serverId: record.from.serverId, action: AuditActions.TRANSFER_CANCEL, status: 'success', details, ipAddress: opts.ip }),
      deps.audit({ userId: record.ownerUserId ?? undefined, serverId: record.to.serverId, action: AuditActions.TRANSFER_CANCEL, status: 'success', details, ipAddress: opts.ip }),
    ]).catch(() => undefined);
  }
  return { ok, ...(ok ? {} : { reason: 'not-running' as const }) };
}

export interface DeleteSourceResult {
  deleted: string[];
  skipped: Array<{ rel: string; reason: string }>;
  failed: Array<{ rel: string; reason: string }>;
  sourceKept: boolean;
}

export class DeleteSourceError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'DELETE_SOURCE_REFUSED') {
    super(message);
    this.name = 'DeleteSourceError';
    this.status = status;
    this.code = code;
  }
}

/**
 * The explicit manual delete for a finished copy or an un-deleted move. `verified` touches only files whose three hashes
 * agreed; `all` is for a job whose copy failed verification, needs an explicit acknowledgement, and still deletes only
 * manifest items one by one through `deleteVerified` (never recursively).
 */
export async function deleteTransferSource(
  id: string,
  opts: { scope: 'verified' | 'all'; account?: DeleteSourceAccount; userId?: string; ip?: string; deps?: Partial<TransferRunnerDeps> },
): Promise<DeleteSourceResult> {
  const deps: TransferRunnerDeps = { ...defaults, ...opts.deps };
  const account: DeleteSourceAccount = opts.account ?? 'widget';
  // The admin retry only ever runs the verified path: unverified source items are never deleted as the service account.
  if (account === 'service' && opts.scope !== 'verified') {
    throw new DeleteSourceError('The admin account may only delete verified items; use the "verified" scope', 400, 'SCOPE_ALL_REFUSED');
  }
  const record = await deps.store.get(id);
  if (!record) throw new DeleteSourceError('Transfer not found', 404, 'NOT_FOUND');
  if (record.status !== 'done' && record.status !== 'failed' && record.status !== 'cancelled') {
    throw new DeleteSourceError('The transfer has not finished yet', 409, 'TRANSFER_NOT_FINISHED');
  }
  const manifest: TransferManifest | null = record.manifest;
  const result = record.result ?? newTransferResult(record);
  if (!manifest) throw new DeleteSourceError('The transfer has no manifest to delete from', 409, 'NO_MANIFEST');

  const port = await deps.createPort(record.from.serverId);
  const allFiles: TransferFileRef[] = [];
  for (const entry of manifest.entries.filter(e => e.kind === 'file')) {
    let sha256: string | undefined = (result.verifiedHashes ?? {})[entry.rel];
    // The all scope is for unverified files; the current content is read once before the script re-reads it right
    // before the unlink. The verified scope only uses the hash the copy actually verified.
    if (opts.scope === 'all' && !sha256) {
      try {
        const path = entry.rel ? port.join(record.from.path, entry.rel) : record.from.path;
        sha256 = (await port.hash(path, record.from.jail)).sha256;
      } catch {
        sha256 = undefined;
      }
    }
    allFiles.push({ rel: entry.rel, size: entry.size, modified: entry.modified, sha256 });
  }
  const allDirs = manifest.kind === 'dir'
    ? ['', ...manifest.entries.filter(e => e.kind === 'dir').map(e => e.rel)]
    : [];
  let files = allFiles;
  const dirs = allDirs;
  if (opts.scope === 'verified') {
    const verified = new Set(result.verifiedRels ?? []);
    files = allFiles.filter(file => verified.has(file.rel));
    if (!files.length) {
      throw new DeleteSourceError('This transfer has no verified items to delete', 409, 'NO_VERIFIED_ITEMS');
    }
  } else if (result.verified) {
    throw new DeleteSourceError('The copy was verified, so the "all" scope is not allowed; use "verified"', 400, 'SCOPE_ALL_REFUSED');
  }

  let deleted: string[];
  let skipped: Array<{ rel: string; reason: string }>;
  let failed: Array<{ rel: string; reason: string }>;
  try {
    const outcome = await port.deleteVerified(record.from.path, files, dirs, record.from.jail, { account });
    deleted = outcome.deleted;
    skipped = outcome.skipped;
    failed = outcome.failed;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const details = detailsOf({ job: id, scope: opts.scope, account, warning: opts.scope === 'all', error: message.slice(0, 300) });
    await Promise.all([
      deps.audit({ userId: opts.userId ?? record.ownerUserId ?? undefined, serverId: record.from.serverId, action: AuditActions.TRANSFER_DELETE_SOURCE, status: 'failure', details, ipAddress: opts.ip }),
      deps.audit({ userId: opts.userId ?? record.ownerUserId ?? undefined, serverId: record.to.serverId, action: AuditActions.TRANSFER_DELETE_SOURCE, status: 'failure', details, ipAddress: opts.ip }),
    ]);
    throw err;
  }

  const allRequested = files.length === allFiles.length && dirs.length === allDirs.length;
  // "already gone" means the item is not there any more, so a retry that finds a previously deleted item is not a
  // reason to keep the source marked as kept. Anything else that was skipped is still there on purpose (a link, a
  // folder that holds something, a file that changed), and a failed item is still there.
  const stillThere = skipped.filter(item => !isAlreadyGoneReason(item.reason));
  const complete = !failed.length && !stillThere.length && deleted.length + skipped.length + failed.length === files.length + dirs.length;
  const sourceKept = !(allRequested && complete);
  // A retry replaces this attempt's entries for the items it named, so a file it has just deleted never stays listed as
  // "not deleted" from the attempt before.
  const attempted = new Set([...files.map(file => file.rel), ...dirs]);
  const updated: TransferResult = {
    ...result,
    deleted: Array.from(new Set([...(result.deleted ?? []), ...deleted])),
    deleteSkipped: [...(result.deleteSkipped ?? []).filter(item => !attempted.has(item.rel)), ...skipped],
    deleteFailed: [...(result.deleteFailed ?? []).filter(item => !attempted.has(item.rel)), ...failed],
    sourceKept,
    manualDelete: { scope: opts.scope, account, deleted, skipped, failed, at: deps.now() },
    warnings: opts.scope === 'all'
      ? [...(result.warnings ?? []), 'A manual delete of unverified source items was acknowledged by the caller']
      : (result.warnings ?? []),
  };
  await deps.store.setResult(id, updated);
  const details = detailsOf({
    job: id, scope: opts.scope, account, warning: opts.scope === 'all', deleted: deleted.slice(0, 200),
    skipped: skipped.length, failed: failed.length, sourceKept,
  });
  const auditStatus = failed.length ? 'failure' : 'success';
  await Promise.all([
    deps.audit({ userId: opts.userId ?? record.ownerUserId ?? undefined, serverId: record.from.serverId, action: AuditActions.TRANSFER_DELETE_SOURCE, status: auditStatus, details, ipAddress: opts.ip }),
    deps.audit({ userId: opts.userId ?? record.ownerUserId ?? undefined, serverId: record.to.serverId, action: AuditActions.TRANSFER_DELETE_SOURCE, status: auditStatus, details, ipAddress: opts.ip }),
  ]);
  return { deleted, skipped, failed, sourceKept };
}

/** At startup: every transfer this node was running when it stopped is marked failed: interrupted. */
export async function recoverInterruptedTransfers(deps: Partial<TransferRunnerDeps> = {}): Promise<number> {
  const store = deps.store ?? transferStore;
  const audit = deps.audit ?? logAudit;
  const before = await store.list({ limit: 200 }).catch(() => []);
  const interrupted = before.filter(record => ACTIVE_TRANSFER_STATUSES.includes(record.status) && record.node === nodeName());
  const count = await store.recoverInterrupted();
  for (const record of interrupted) {
    const details = detailsOf({ job: record.id, mode: record.mode, verified: false, sourceKept: true, message: 'Interrupted: Bosun restarted; the source was not changed' });
    await Promise.all([
      audit({ userId: record.ownerUserId ?? undefined, serverId: record.from.serverId, action: AuditActions.TRANSFER_INTERRUPTED, status: 'failure', details }),
      audit({ userId: record.ownerUserId ?? undefined, serverId: record.to.serverId, action: AuditActions.TRANSFER_INTERRUPTED, status: 'failure', details }),
    ]).catch(() => undefined);
  }
  return count;
}

/** Test hook: how many transfers this process is running. */
export const runningTransferCount = (): number => runningTransfers.size;
