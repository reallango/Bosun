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
import { SAME_FILE_REASON, SAME_FOLDER_REASON, SameStorageProbe, type SameStorageItems } from './same-storage';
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

const depthOf = (rel: string): number => (rel === '' ? 0 : rel.split('/').length);

/**
 * The delete scripts remove folders in the order they are given, so the deepest come first and the source root `''`
 * last; otherwise the root is refused as "not empty" before its children are gone and stays behind.
 */
const deepestFirst = (dirs: string[]): string[] => [...dirs].sort((a, b) => depthOf(b) - depthOf(a));

/** Delete-step warnings that stop being true once the source is gone. */
const DELETE_WARNING = /source items could not be deleted|source could not be deleted/i;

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
 * The delete-related part of a result after a manual delete, rebuilt so it names only what really happened: a delete-stage
 * failure for an item that is now gone is dropped from `failed`, and a delete warning that is no longer true is dropped
 * from `warnings`. The caller then writes the job's status and message from the rebuilt result.
 */
function reconcileDelete(input: {
  result: TransferResult;
  attempted: Set<string>;
  gone: Set<string>;
  alreadyGone: Set<string>;
  failed: Array<{ rel: string; reason: string }>;
  sourceKept: boolean;
  account: DeleteSourceAccount;
  mode: 'copy' | 'move';
  allFiles: TransferFileRef[];
}): { result: TransferResult; serviceFailed: string[] } {
  const { result, attempted, gone, alreadyGone, failed, sourceKept, account, mode, allFiles } = input;
  const copyFailures = (result.failed ?? []).filter(item => item.stage !== 'delete');
  const keptFailures = (result.failed ?? [])
    .filter(item => item.stage === 'delete' && !attempted.has(item.rel) && !gone.has(item.rel) && !alreadyGone.has(item.rel));
  const deleteFailures = [...keptFailures, ...failed.map(item => ({ ...item, stage: 'delete' as const }))];
  const warnings = (result.warnings ?? []).filter(warning => sourceKept || !DELETE_WARNING.test(warning));
  // Files deleted from the source, so a move's "N files deleted" count covers the manual delete too.
  const fileRels = new Set(allFiles.map(file => file.rel));
  const moved = mode === 'move'
    ? Array.from(new Set([...(result.deleted ?? []), ...Array.from(gone)])).filter(rel => fileRels.has(rel)).length
    : result.moved;
  // The admin account already tried these and could not remove them, so the same retry is not offered again.
  const serviceFailed = Array.from(new Set([
    ...(result.manualDelete?.serviceFailed ?? []).filter(rel => !gone.has(rel)),
    ...(account === 'service' ? failed.map(item => item.rel) : []),
  ]));
  return { result: { ...result, moved, failed: [...copyFailures, ...deleteFailures], warnings }, serviceFailed };
}

/** The success sentence after a manual delete that removed the last source item. */
function deletedSourceMessage(result: TransferResult, record: TransferJobRecord, account: DeleteSourceAccount): string {
  const where = result.destinationRoot ?? record.to.dir;
  const files = `${result.copied} file${result.copied === 1 ? '' : 's'}`;
  const how = account === 'service' ? 'with the admin account' : 'after a manual retry';
  return `Copied and verified ${files} (${result.bytesCopied} bytes) to ${where}; the original was deleted ${how}`;
}

/** The failure sentence after a manual delete that still left something behind: only what really remains is named. */
function remainingFailureMessage(result: TransferResult): string {
  const first = result.failed.find(item => item.stage !== 'delete') ?? result.failed[0];
  if (first) return `Failed: ${first.reason}`;
  const left = new Set([
    ...result.deleteFailed.map(item => item.rel),
    ...result.deleteSkipped.filter(item => !isAlreadyGoneReason(item.reason)).map(item => item.rel),
  ]).size;
  return `Failed: the source could not be fully deleted; ${left} item${left === 1 ? ' is' : 's are'} still there`;
}

interface DestinationCheck {
  files: TransferFileRef[];
  dirs: string[];
  skipped: Array<{ rel: string; reason: string }>;
}

const parentRel = (rel: string): string => {
  const cut = rel.lastIndexOf('/');
  return cut < 0 ? '' : rel.slice(0, cut);
};

/**
 * One `tree` call proves the destination still holds the verified copy. The tree is also what makes the source-delete
 * probe cheap: every accepted file is a real file under `destinationRoot`, and every accepted folder is a real folder
 * there, so the probe only has to compare the two roots (or a single file's parents). A truncated or unreadable tree
 * only covers the entries it returned; a file it does not cover is skipped, never deleted.
 */
async function checkDestination(
  destination: TransferPort,
  destinationRoot: string,
  jail: string | undefined,
  manifestKind: 'file' | 'dir',
  files: TransferFileRef[],
  dirs: string[],
  verifiedHashes: Record<string, string>,
): Promise<DestinationCheck> {
  const skipped: Array<{ rel: string; reason: string }> = [];
  let tree: TransferManifest;
  try {
    tree = await destination.tree(destinationRoot, jail);
  } catch (err) {
    const reason = `the destination could not be checked: ${err instanceof Error ? err.message : String(err)}`;
    return {
      files: [],
      dirs: [],
      skipped: [...files.map(file => ({ rel: file.rel, reason })), ...dirs.map(rel => ({ rel, reason }))],
    };
  }

  const entries = new Map<string, TransferManifest['entries'][number]>();
  for (const entry of tree.entries) entries.set(entry.rel, entry);

  const truncatedFolder = 'the destination listing was truncated before this folder';
  const truncatedFile = 'the destination listing was truncated before this file';
  const missingFolder = 'the destination folder is no longer at the destination';
  const notFolder = 'the destination folder is no longer a folder at the destination';
  const unreadableFolder = 'the destination folder could not be read at the destination';
  const dirReason = new Map<string, string>();
  if (manifestKind === 'dir') {
    const root = entries.get('');
    if (tree.kind !== 'dir' || (root && root.kind !== 'dir')) dirReason.set('', 'the destination is no longer a folder');
    else if (root?.unreadable) dirReason.set('', unreadableFolder);
  }
  for (const rel of [...dirs].sort((a, b) => depthOf(a) - depthOf(b))) {
    if (rel === '') continue;
    const inherited = dirReason.get(parentRel(rel));
    if (inherited) { dirReason.set(rel, inherited); continue; }
    const entry = entries.get(rel);
    if (!entry) { dirReason.set(rel, tree.truncated ? truncatedFolder : missingFolder); continue; }
    if (entry.kind !== 'dir') { dirReason.set(rel, notFolder); continue; }
    if (entry.unreadable) { dirReason.set(rel, unreadableFolder); continue; }
  }
  for (const rel of dirs) {
    const reason = dirReason.get(rel);
    if (reason) skipped.push({ rel, reason });
  }

  const accepted: TransferFileRef[] = [];
  for (const file of files) {
    const parentReason = manifestKind === 'dir' ? dirReason.get(parentRel(file.rel)) : undefined;
    if (parentReason) { skipped.push({ rel: file.rel, reason: parentReason }); continue; }
    const entry = entries.get(file.rel);
    if (!entry) {
      skipped.push({ rel: file.rel, reason: tree.truncated ? truncatedFile : 'the verified copy is no longer at the destination' });
      continue;
    }
    if (entry.kind !== 'file') {
      skipped.push({ rel: file.rel, reason: 'the verified copy is no longer a regular file at the destination' });
      continue;
    }
    if (entry.size !== file.size) {
      skipped.push({ rel: file.rel, reason: 'the destination copy no longer has the verified size' });
      continue;
    }
    if (entry.modified === file.modified) { accepted.push(file); continue; }
    const expected = file.sha256 ?? verifiedHashes[file.rel];
    if (!expected) {
      skipped.push({ rel: file.rel, reason: 'the verified content hash is missing, so the destination copy could not be checked' });
      continue;
    }
    try {
      const hash = await destination.hash(destination.join(destinationRoot, file.rel), jail);
      if (hash.size !== file.size) {
        skipped.push({ rel: file.rel, reason: 'the destination copy no longer has the verified size' });
      } else if (hash.sha256 !== expected) {
        skipped.push({ rel: file.rel, reason: 'the destination copy no longer has the verified content' });
      } else {
        accepted.push(file);
      }
    } catch (err) {
      skipped.push({ rel: file.rel, reason: `the destination copy could not be checked: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  return {
    files: accepted,
    dirs: dirs.filter(rel => !dirReason.has(rel)),
    skipped,
  };
}

/**
 * The explicit manual delete for a finished copy or an un-deleted move. Only a verified copy may have its source deleted:
 * the scope is always `verified`, and `result.verified` must be true. An unverified job is refused, because the copies it
 * names may have been discarded and no file of it is known to exist at the destination.
 */
export async function deleteTransferSource(
  id: string,
  opts: { scope: 'verified' | 'all'; account?: DeleteSourceAccount; userId?: string; ip?: string; deps?: Partial<TransferRunnerDeps> },
): Promise<DeleteSourceResult> {
  const deps: TransferRunnerDeps = { ...defaults, ...opts.deps };
  const account: DeleteSourceAccount = opts.account ?? 'widget';
  // Unverified source items are never deleted, as any account: the "all" scope was removed for that reason.
  if (opts.scope !== 'verified') {
    throw new DeleteSourceError('Source items are never deleted without a verified copy; the "all" scope is not available', 400, 'SCOPE_ALL_REFUSED');
  }
  const record = await deps.store.get(id);
  if (!record) throw new DeleteSourceError('Transfer not found', 404, 'NOT_FOUND');
  if (record.status !== 'done' && record.status !== 'failed' && record.status !== 'cancelled') {
    throw new DeleteSourceError('The transfer has not finished yet', 409, 'TRANSFER_NOT_FINISHED');
  }
  const manifest: TransferManifest | null = record.manifest;
  const result = record.result ?? newTransferResult(record);
  if (!manifest) throw new DeleteSourceError('The transfer has no manifest to delete from', 409, 'NO_MANIFEST');
  // Stored results from before the staging fix can name files whose copies were discarded. A record that is not verified
  // may therefore not be trusted, whatever its verifiedRels says.
  if (!result.verified) {
    throw new DeleteSourceError('The copy was not verified, so no source file may be deleted; the original stays', 409, 'COPY_NOT_VERIFIED');
  }

  const port = await deps.createPort(record.from.serverId);
  const allFiles: TransferFileRef[] = manifest.entries.filter(e => e.kind === 'file').map(entry => ({
    rel: entry.rel,
    size: entry.size,
    modified: entry.modified,
    sha256: (result.verifiedHashes ?? {})[entry.rel],
  }));
  const allDirs = manifest.kind === 'dir'
    ? ['', ...manifest.entries.filter(e => e.kind === 'dir').map(e => e.rel)]
    : [];
  let dirs = deepestFirst(allDirs);
  const verified = new Set(result.verifiedRels ?? []);
  let files = allFiles.filter(file => verified.has(file.rel));
  if (!files.length) {
    throw new DeleteSourceError('This transfer has no verified items to delete', 409, 'NO_VERIFIED_ITEMS');
  }

  // The source may only go while its verified copy is in place. A file whose destination counterpart is missing or has a
  // different size is skipped, not deleted; an unreachable destination refuses the whole delete.
  const destinationRoot = result.destinationRoot;
  if (!destinationRoot) {
    throw new DeleteSourceError('The verified copy has no recorded destination, so no source file may be deleted', 409, 'NO_DESTINATION');
  }
  let destination: TransferPort;
  try {
    destination = await deps.createPort(record.to.serverId);
  } catch (err) {
    throw new DeleteSourceError(`The destination could not be checked, so no source file was deleted (${err instanceof Error ? err.message : String(err)})`, 502, 'DESTINATION_UNREACHABLE');
  }
  const checked = await checkDestination(
    destination, destinationRoot, record.to.jail, manifest.kind, files, dirs, result.verifiedHashes ?? {},
  );
  const preSkipped = checked.skipped;
  files = checked.files;
  dirs = checked.dirs;

  // The destination may be the source itself (two server entries, one storage). Nothing recorded at transfer time can
  // prove otherwise, so probe the live directories before naming a source item.
  const requestedFiles = files;
  const requestedDirs = dirs;
  const probe = new SameStorageProbe({
    source: port, destination, sourceJail: record.from.jail, destinationJail: record.to.jail,
    // The service account deletes, but the probe reads as the widget account. An "absent" marker from a folder the
    // widget account cannot enter is not proof of different storage, so require a readable listing first.
    listControl: account === 'service',
  });
  let same: SameStorageItems = { files: new Set(), dirs: new Set() };
  if (requestedFiles.length || requestedDirs.length) {
    try {
      same = await probe.findSameItems(record.from.path, destinationRoot, requestedFiles, requestedDirs, manifest.kind);
    } catch (err) {
      throw new DeleteSourceError(
        `The source and the destination could not be proven different, so no source file was deleted (${err instanceof Error ? err.message : String(err)})`,
        409, 'SAME_STORAGE_UNKNOWN',
      );
    }
  }
  const sameSkipped = [
    ...Array.from(same.files, rel => ({ rel, reason: SAME_FILE_REASON })),
    ...Array.from(same.dirs, rel => ({ rel, reason: SAME_FOLDER_REASON })),
  ];
  files = requestedFiles.filter(file => !same.files.has(file.rel));
  dirs = requestedDirs.filter(rel => !same.dirs.has(rel));

  let deleted: string[] = [];
  let skipped: Array<{ rel: string; reason: string }> = [...preSkipped, ...sameSkipped];
  let failed: Array<{ rel: string; reason: string }> = [];
  if (files.length || dirs.length) {
    try {
      const outcome = await port.deleteVerified(record.from.path, files, dirs, record.from.jail, { account });
      deleted = outcome.deleted;
      skipped = [...skipped, ...outcome.skipped];
      failed = outcome.failed;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const details = detailsOf({ job: id, scope: opts.scope, account, error: message.slice(0, 300) });
      await Promise.all([
        deps.audit({ userId: opts.userId ?? record.ownerUserId ?? undefined, serverId: record.from.serverId, action: AuditActions.TRANSFER_DELETE_SOURCE, status: 'failure', details, ipAddress: opts.ip }),
        deps.audit({ userId: opts.userId ?? record.ownerUserId ?? undefined, serverId: record.to.serverId, action: AuditActions.TRANSFER_DELETE_SOURCE, status: 'failure', details, ipAddress: opts.ip }),
      ]);
      throw err;
    }
  }

  const allRequested = files.length === allFiles.length && dirs.length === allDirs.length;
  // "already gone" means the item is not there any more, so a retry that finds a previously deleted item is not a
  // reason to keep the source marked as kept. Anything else that was skipped is still there on purpose (a link, a
  // folder that holds something, a file that changed), and a failed item is still there.
  const gone = new Set(deleted);
  const alreadyGone = new Set(skipped.filter(item => isAlreadyGoneReason(item.reason)).map(item => item.rel));
  const stillThere = skipped.filter(item => !isAlreadyGoneReason(item.reason));
  const complete = !failed.length && !stillThere.length && deleted.length + skipped.length + failed.length === files.length + dirs.length;
  const sourceKept = !(allRequested && complete);
  // A retry replaces this attempt's entries for the items it named, so a file it has just deleted never stays listed as
  // "not deleted" from the attempt before. A file skipped because its destination copy is gone counts as named too.
  const attempted = new Set([...requestedFiles.map(file => file.rel), ...preSkipped.map(item => item.rel), ...requestedDirs]);
  const reconciled = reconcileDelete({
    result, attempted, gone, alreadyGone, failed, sourceKept, account, mode: record.mode, allFiles,
  });
  const updated: TransferResult = {
    ...reconciled.result,
    deleted: Array.from(new Set([...(result.deleted ?? []), ...deleted])),
    deleteSkipped: [...(result.deleteSkipped ?? []).filter(item => !attempted.has(item.rel)), ...skipped],
    deleteFailed: [...(result.deleteFailed ?? []).filter(item => !attempted.has(item.rel)), ...failed],
    sourceKept,
    manualDelete: { scope: opts.scope, account, deleted, skipped, failed, at: deps.now(), ...(reconciled.serviceFailed.length ? { serviceFailed: reconciled.serviceFailed } : {}) },
    warnings: reconciled.result.warnings,
  };
  // A job whose copy failed is never turned into a success, and a cancelled job keeps its status.
  let status: 'done' | 'failed' | 'cancelled' = record.status === 'cancelled' ? 'cancelled' : record.status === 'done' ? 'done' : 'failed';
  let message = record.message ?? '';
  if (record.status !== 'cancelled' && !sourceKept && updated.verified) {
    status = 'done';
    message = deletedSourceMessage(updated, record, account);
  } else if (record.status === 'failed') {
    message = remainingFailureMessage(updated);
  }
  await deps.store.setOutcome(id, status, updated, message, deps.now());
  const details = detailsOf({
    job: id, scope: opts.scope, account, deleted: deleted.slice(0, 200),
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
