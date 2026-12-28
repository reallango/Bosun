/**
 * The cross-server transfer engine. It knows nothing about SSH or the File Manager: it reads the source through one
 * `TransferPort`, writes through another, and applies the safety rules:
 *
 *  - COPY never changes the source.
 *  - MOVE deletes source items only after the whole copy was verified by content, and only through `deleteVerified`
 *    (which re-checks size and modified time immediately before each delete). Any doubt keeps the original.
 *  - A folder is built in a hidden staging folder and renamed into place only after every file verified.
 *  - Links and special files are reported, never followed or copied; they also keep their source folder.
 */
import { relayStream } from './relay';
import { destinationProblems, stagingNameFor, uniqueName, uploadTempNameFor } from './names';
import {
  TransferCancelled, TransferFatalError, TransferFileError, TransferPreflightError,
  type TransferFileRef, type TransferLimits, type TransferManifest,
  type TransferIssue, type TransferLeftover, type TransferManifestEntry, type TransferPort, type TransferProgress,
  type TransferRequest, type TransferResult,
} from './types';
import { SAME_FILE_REASON, SAME_FOLDER_REASON, SameStorageProbe, type SameStorageItems } from './same-storage';

export interface TransferEngineOptions {
  jobId: string;
  request: TransferRequest;
  source: TransferPort;
  destination: TransferPort;
  limits: TransferLimits;
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
  onPhase?: (phase: 'running' | 'verifying' | 'deleting') => void;
  onManifest?: (manifest: TransferManifest) => void | Promise<void>;
  /**
   * Called whenever the result changes outside progress: today, when a staging folder is recorded as left behind or when
   * one is removed. The runner stores it, so a restart mid-copy still knows which folder to name.
   */
  onResult?: (result: TransferResult) => void | Promise<void>;
}

export interface TransferOutcome {
  status: 'done' | 'failed' | 'cancelled';
  result: TransferResult;
  message: string;
  /** A machine-readable reason for a refusal, e.g. `PACKAGE_OUTDATED`; absent for ordinary failures. */
  code?: string;
}

interface EngineState {
  opts: TransferEngineOptions;
  result: TransferResult;
  progress: TransferProgress;
  controller: AbortController;
  external: AbortSignal | undefined;
  fatal: Error | null;
  /** The relay's SHA-256 for each file, recorded before verification so cleanup can remove a complete upload. */
  relayedHashes: Map<string, string>;
  /** The source and the destination turned out to be one file (two server entries, one storage); a move keeps it. */
  sameFile: boolean;
  /** The verified copy was renamed onto its target. Nothing may delete the target or pretend the job was cancelled. */
  committed: boolean;
}

interface PreflightInfo {
  manifest: TransferManifest;
  rootName: string;
  targetName: string;
  targetPath: string;
  overwriteTarget: boolean;
  skippedRoot: boolean;
}

const depth = (rel: string): number => (rel === '' ? 0 : rel.split('/').length);
const parentRel = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const baseRel = (rel: string): string => (rel.includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 500);

export function newTransferResult(request: TransferRequest): TransferResult {
  return {
    verified: false,
    copied: 0,
    moved: 0,
    deleted: [],
    verifiedRels: [],
    verifiedHashes: {},
    skipped: [],
    failed: [],
    sourceKept: true,
    sourceRoot: request.from.path,
    destinationRoot: null,
    bytesCopied: 0,
    filesTotal: 0,
    bytesTotal: 0,
    mtimeNotPreserved: [],
    mtimeNotPreservedCount: 0,
    deleteSkipped: [],
    deleteFailed: [],
    warnings: [],
    leftovers: [],
    reason: '',
  };
}

/**
 * Record a folder this job created at the destination and did not remove, and store it at once: a process that dies
 * before the job finishes never gets to write its final result, so the job row has to know about the folder already.
 */
async function noteLeftover(state: EngineState, leftover: TransferLeftover): Promise<void> {
  const list = state.result.leftovers ?? (state.result.leftovers = []);
  const existing = list.find(l => l.serverId === leftover.serverId && l.path === leftover.path);
  if (existing) {
    if (existing.reason === leftover.reason) return;
    existing.reason = leftover.reason;
  } else {
    list.push(leftover);
  }
  await persistResult(state);
}

/** The folder is gone (cleaned up, or renamed into place): forget it. */
async function clearLeftover(state: EngineState, serverId: string, path: string): Promise<void> {
  const list = state.result.leftovers;
  if (!list?.length) return;
  const kept = list.filter(l => !(l.serverId === serverId && l.path === path));
  if (kept.length === list.length) return;
  state.result.leftovers = kept;
  await persistResult(state);
}

async function persistResult(state: EngineState): Promise<void> {
  try {
    await state.opts.onResult?.(state.result);
  } catch {
    // Storing an intermediate result is a convenience; a failure there must never fail the transfer itself.
  }
}

function emitProgress(state: EngineState): void {
  state.opts.onProgress?.({
    filesDone: state.progress.filesDone,
    filesTotal: state.progress.filesTotal,
    bytesDone: state.progress.bytesDone,
    bytesTotal: state.progress.bytesTotal,
    current: state.progress.current,
  });
}

function setPhase(state: EngineState, phase: 'running' | 'verifying' | 'deleting'): void {
  state.opts.onPhase?.(phase);
}

function checkAbort(state: EngineState): void {
  if (state.external?.aborted) throw new TransferCancelled();
  if (state.controller.signal.aborted) throw state.fatal ?? new TransferFatalError('the transfer stopped');
}

function noteMtime(state: EngineState, rel: string): void {
  if (state.result.mtimeNotPreserved.length < 100) state.result.mtimeNotPreserved.push(rel);
  state.result.mtimeNotPreservedCount += 1;
}

/** A done message has to say when the copy kept the bytes but not the times, or the user never learns it happened. */
function mtimeNote(result: TransferResult): string {
  const n = result.mtimeNotPreservedCount;
  if (!n) return '';
  return `; modified times were not preserved for ${n} file${n === 1 ? '' : 's'}`;
}

function fileRefs(manifest: TransferManifest): TransferFileRef[] {
  return manifest.entries.filter(e => e.kind === 'file').map(e => ({ rel: e.rel, size: e.size, modified: e.modified }));
}

function resultFor(status: 'done' | 'failed' | 'cancelled', result: TransferResult, message: string, code?: string): TransferOutcome {
  result.reason = message;
  return code ? { status, result, message, code } : { status, result, message };
}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(new TransferCancelled());
    };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, error => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

function raceAbort<T extends { abort: () => Promise<void> }>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(new TransferCancelled());
      promise.then(session => session.abort()).catch(() => undefined);
    };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, error => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

export async function runTransferEngine(opts: TransferEngineOptions): Promise<TransferOutcome> {
  const controller = new AbortController();
  const state: EngineState = {
    opts,
    result: newTransferResult(opts.request),
    progress: { filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0, current: null },
    controller,
    external: opts.signal,
    fatal: null,
    relayedHashes: new Map(),
    sameFile: false,
    committed: false,
  };
  const onExternalAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) return resultFor('cancelled', state.result, 'Cancelled; the source was not changed');
    opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    return await execute(state);
  } catch (err) {
    if (err instanceof TransferCancelled) {
      return resultFor('cancelled', state.result, 'Cancelled; the source was not changed');
    }
    if (err instanceof TransferPreflightError) {
      for (const problem of err.problems) {
        const issue: TransferIssue = { rel: '', reason: problem, stage: 'copy' };
        if (err.code) issue.code = err.code;
        state.result.failed.push(issue);
      }
      return resultFor('failed', state.result, `Not started: ${err.message}`, err.code);
    }
    if (err instanceof TransferFatalError) {
      state.result.failed.push({ rel: '', reason: err.message, stage: 'copy' });
      return resultFor('failed', state.result, `Stopped: ${err.message}`);
    }
    state.result.failed.push({ rel: '', reason: messageOf(err), stage: 'copy' });
    return resultFor('failed', state.result, `Failed: ${messageOf(err)}`);
  } finally {
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

async function execute(state: EngineState): Promise<TransferOutcome> {
  const { request } = state.opts;
  const info = await preflight(state);
  await state.opts.onManifest?.(info.manifest);
  if (info.skippedRoot) {
    state.result.skipped.push({ rel: info.rootName, reason: 'the destination already has an item with that name', stage: 'copy' });
    return resultFor('done', state.result, `Skipped: the destination already has "${info.targetName}"`);
  }
  if (info.manifest.kind === 'dir') await copyFolder(state, info);
  else await copyFile(state, info);

  if (request.mode === 'move') await deleteMoveSource(state, info);
  else state.result.sourceKept = true;

  if (state.result.failed.length) {
    const first = state.result.failed[0];
    return resultFor('failed', state.result, `Failed: ${first.reason}`);
  }
  if (state.result.verified) {
    const where = state.result.destinationRoot ?? request.to.dir;
    if (request.mode === 'move') {
      if (!state.result.sourceKept) {
        return resultFor('done', state.result, `Moved ${state.result.moved} file${state.result.moved === 1 ? '' : 's'} (${state.result.bytesCopied} bytes) to ${where}; the source was deleted${mtimeNote(state.result)}`);
      }
      return resultFor('done', state.result, `Copied and verified ${state.result.copied} file${state.result.copied === 1 ? '' : 's'} (${state.result.bytesCopied} bytes) to ${where}; the source was kept${mtimeNote(state.result)}`);
    }
    return resultFor('done', state.result, `Copied and verified ${state.result.copied} file${state.result.copied === 1 ? '' : 's'} (${state.result.bytesCopied} bytes) to ${where}${mtimeNote(state.result)}`);
  }
  return resultFor('failed', state.result, 'Failed: the copy was not verified');
}

const trimPath = (path: string): string => {
  let p = String(path ?? '');
  while (p.length > 1 && (p.endsWith('/') || p.endsWith('\\'))) p = p.slice(0, -1);
  return p;
};

const isRootPath = (path: string): boolean => path === '/' || /^[A-Za-z]:$/.test(trimPath(path));

/**
 * A move deletes its source once every byte is verified, so the source must be something the user picked *inside* the
 * allowed folder. Moving the allowed folder itself copied everything and then deleted every file under it, leaving the
 * jail root behind: a legal-looking result that destroyed the jail.
 */
function isJailRoot(path: string, jail: string | undefined, caseInsensitive: boolean): boolean {
  const source = trimPath(path);
  if (jail && source && (caseInsensitive ? source.toLowerCase() === trimPath(jail).toLowerCase() : source === trimPath(jail))) return true;
  // With no jail the scripts fall back to the filesystem root, which is never a legal move source either.
  return isRootPath(source);
}

async function preflight(state: EngineState): Promise<PreflightInfo> {
  const { request, source, destination, limits } = state.opts;
  if (request.mode === 'move' && isJailRoot(request.from.path, request.from.jail, source.caseInsensitive)) {
    throw new TransferPreflightError(['the source is the allowed folder itself; a move never deletes the allowed folder']);
  }
  const manifest = await source.tree(request.from.path, request.from.jail);
  state.result.filesTotal = manifest.files;
  state.result.bytesTotal = manifest.bytes;
  state.progress.filesTotal = manifest.files;
  state.progress.bytesTotal = manifest.bytes;
  emitProgress(state);

  const problems: string[] = [];
  if (manifest.truncated) problems.push('the source listing was cut short, so the whole tree is not known');
  const unreadable = manifest.entries.filter(e => e.unreadable === true);
  for (const entry of unreadable.slice(0, 200)) {
    problems.push(`${entry.rel || 'the source folder'} cannot be read, so the whole tree is not known`);
  }
  if (unreadable.length > 200) problems.push(`and ${unreadable.length - 200} more folders cannot be read`);
  // The engine creates a folder for every dir entry and uploads every file entry, so a listing that names one item
  // twice would fail halfway through the copy. Refuse it before anything is written. A destination that ignores case
  // makes "Sub" and "sub" the same item, so the key is folded there.
  const seenRels = new Set<string>();
  const duplicates: string[] = [];
  for (const entry of manifest.entries) {
    const key = destination.caseInsensitive ? entry.rel.toLowerCase() : entry.rel;
    if (seenRels.has(key)) duplicates.push(entry.rel);
    else seenRels.add(key);
  }
  for (const rel of duplicates.slice(0, 200)) {
    problems.push(`the source listing contains the same item twice: ${rel || 'the source folder'}`);
  }
  if (duplicates.length > 200) problems.push(`and ${duplicates.length - 200} more items are listed twice`);
  const rootEntry = manifest.entries.find(e => e.rel === '');
  if (manifest.kind === 'file') {
    if (manifest.entries.length !== 1 || manifest.entries[0].kind !== 'file' || manifest.entries[0].rel !== '') {
      problems.push('the source manifest for a single file is not exactly one regular file');
    }
  } else if (rootEntry) {
    if (rootEntry.unreadable) {
      // Already reported above: the folder entry is only here to say it could not be read.
    } else if (rootEntry.kind === 'link') problems.push('the source is a symbolic link; links are never followed');
    else if (rootEntry.kind === 'other') problems.push('the source is a special file; it is never copied');
    else problems.push('the source manifest names the root inside its own entries');
  }
  if (manifest.files > limits.maxFiles) {
    problems.push(`the transfer has ${manifest.files} files, over the ${limits.maxFiles} file limit`);
  }
  if (manifest.bytes > limits.maxBytes) {
    problems.push(`the transfer is ${manifest.bytes} bytes, over the ${limits.maxBytes} byte limit`);
  }
  const tooBig = manifest.entries.filter(e => e.kind === 'file' && e.size > limits.maxFileBytes);
  for (const entry of tooBig.slice(0, 200)) {
    problems.push(`${entry.rel || 'the file'} is ${entry.size} bytes, over the ${limits.maxFileBytes} byte per-file limit`);
  }
  if (tooBig.length > 200) problems.push(`and ${tooBig.length - 200} more files are over the per-file limit`);

  const destinationStat = await destination.stat(request.to.dir, request.to.jail);
  if (!destinationStat || destinationStat.kind !== 'dir') {
    problems.push(`the destination "${request.to.dir}" is not a folder`);
  } else {
    const free = await destination.freeSpace(request.to.dir, request.to.jail);
    if (free < manifest.bytes) {
      problems.push(`the destination has ${free} free bytes, less than the ${manifest.bytes} bytes to copy`);
    }
  }

  const rootName = source.baseName(manifest.root || request.from.path);
  if (!rootName) problems.push('the source root has no name to give the destination');
  if (rootName) {
    const staging = manifest.kind === 'dir' ? stagingNameFor(state.opts.jobId) : undefined;
    problems.push(...destinationProblems(manifest, rootName, request.to.dir, destination, staging));
  }
  if (problems.length) throw new TransferPreflightError(problems);

  for (const entry of manifest.entries) {
    if (entry.kind === 'link') {
      state.result.skipped.push({ rel: entry.rel || rootName, reason: 'symbolic link; links are never followed or copied', stage: 'copy' });
    } else if (entry.kind === 'other') {
      state.result.skipped.push({ rel: entry.rel || rootName, reason: 'special file; it is never copied', stage: 'copy' });
    }
  }

  let targetName = rootName;
  let targetPath = destination.join(request.to.dir, targetName);
  let targetStat = await destination.stat(targetPath, request.to.jail);
  let overwriteTarget = false;
  if (targetStat) {
    if (request.conflict === 'skip') {
      return { manifest, rootName, targetName, targetPath, overwriteTarget: false, skippedRoot: true };
    }
    if (request.conflict === 'rename') {
      targetName = await uniqueName(rootName, manifest.kind === 'dir', async candidate =>
        !!(await destination.stat(destination.join(request.to.dir, candidate), request.to.jail)));
      targetPath = destination.join(request.to.dir, targetName);
      targetStat = null;
      const renamed = destinationProblems(manifest, targetName, request.to.dir, destination, manifest.kind === 'dir' ? stagingNameFor(state.opts.jobId) : undefined);
      if (renamed.length) throw new TransferPreflightError(renamed);
    } else if (request.conflict === 'overwrite') {
      const existing = targetStat.kind === 'dir' ? 'a folder'
        : targetStat.kind === 'file' ? 'a file'
        : targetStat.kind === 'link' ? 'a link'
        : 'a special file';
      if (manifest.kind === 'dir') {
        // Whatever is already there, a folder is never replaced in place; the staging rename would refuse it only
        // after the whole folder had been copied.
        throw new TransferPreflightError([
          `the destination already has ${existing} named "${rootName}"; a folder is never replaced in place, use the rename or skip conflict policy`,
        ]);
      }
      if (targetStat.kind !== 'file') {
        throw new TransferPreflightError([
          `the destination already has ${existing} named "${rootName}"; only a regular file is replaced, use the rename or skip conflict policy`,
        ]);
      }
      // An older File Manager package cannot replace a file at all, and finding that out after the bytes moved would
      // waste the whole copy. The port states the requirement in its own words; the engine stays package-agnostic.
      destination.assertCanReplace?.();
      overwriteTarget = true;
    }
  }
  return { manifest, rootName, targetName, targetPath, overwriteTarget, skippedRoot: false };
}

async function copyFolder(state: EngineState, info: PreflightInfo): Promise<void> {
  const { request, source, destination, limits } = state.opts;
  const staging = destination.join(request.to.dir, stagingNameFor(state.opts.jobId));
  if (await destination.stat(staging, request.to.jail)) {
    throw new TransferPreflightError([`the staging folder "${staging}" already exists; nothing was copied`]);
  }
  await destination.mkdir(staging, request.to.jail);
  await noteLeftover(state, {
    serverId: request.to.serverId,
    path: staging,
    reason: 'the hidden staging folder of a copy that has not finished',
  });

  const dirs = info.manifest.entries.filter(e => e.kind === 'dir').sort((a, b) => depth(a.rel) - depth(b.rel));
  try {
    for (const dir of dirs) {
      await destination.mkdir(destination.join(staging, dir.rel), request.to.jail);
    }
  } catch (err) {
    await cleanupStaging(state, staging, [], info.manifest);
    throw err;
  }

  const files = info.manifest.entries.filter(e => e.kind === 'file').sort((a, b) => a.rel.localeCompare(b.rel));
  const created: Array<{ rel: string; path: string }> = [];
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      checkAbort(state);
      const index = next++;
      if (index >= files.length) return;
      const entry = files[index];
      state.progress.current = entry.rel;
      emitProgress(state);
      const sourcePath = source.join(request.from.path, entry.rel);
      const destDir = destination.join(staging, parentRel(entry.rel));
      const destName = baseRel(entry.rel);
      try {
        const done = await copyOne(state, entry, sourcePath, destDir, destName, 'overwrite', false, false);
        state.result.copied += 1;
        state.result.bytesCopied += done.bytes;
        state.result.verifiedRels.push(entry.rel);
        created.push({ rel: entry.rel, path: done.finalPath });
      } catch (err) {
        if (err instanceof TransferFileError) {
          state.result.failed.push({ rel: entry.rel, reason: err.message, stage: err.stage });
          if (err.createdPath) created.push({ rel: entry.rel, path: err.createdPath });
        } else {
          if (err instanceof TransferFatalError && !state.fatal) {
            state.fatal = err;
            state.controller.abort();
          }
          throw err;
        }
      } finally {
        state.progress.filesDone += 1;
        state.progress.current = null;
        emitProgress(state);
      }
    }
  };

  const workers = Math.max(1, Math.min(limits.streams, Math.max(1, files.length)));
  const settled = await Promise.allSettled(Array.from({ length: workers }, () => worker()));
  const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (rejected) {
    await cleanupStaging(state, staging, created, info.manifest);
    throw rejected.reason;
  }
  if (state.external?.aborted) {
    await cleanupStaging(state, staging, created, info.manifest);
    throw new TransferCancelled();
  }

  if (state.result.failed.length) {
    await cleanupStaging(state, staging, created, info.manifest);
    state.result.reason = `Failed: ${state.result.failed[0].reason}`;
    return;
  }

  try {
    await destination.rename(staging, info.targetPath, request.to.jail);
    state.committed = true;
  } catch (err) {
    await cleanupStaging(state, staging, created, info.manifest);
    state.result.failed.push({ rel: info.rootName, reason: `the staging folder could not be renamed into place: ${messageOf(err)}`, stage: 'copy' });
    return;
  }
  state.result.verified = true;
  state.result.destinationRoot = info.targetPath;
  await clearLeftover(state, request.to.serverId, staging);
}

async function copyFile(state: EngineState, info: PreflightInfo): Promise<void> {
  const { request } = state.opts;
  const entry = info.manifest.entries[0];
  state.progress.current = entry.rel || info.rootName;
  emitProgress(state);
  try {
    const done = await copyOne(state, entry, request.from.path, request.to.dir, info.targetName,
      info.overwriteTarget ? 'overwrite' : 'skip', info.overwriteTarget, true);
    state.result.copied = 1;
    state.result.bytesCopied = done.bytes;
    state.result.verifiedRels.push(entry.rel);
    state.result.verified = true;
    state.result.destinationRoot = done.finalPath;
  } catch (err) {
    if (err instanceof TransferFileError) {
      state.result.failed.push({ rel: entry.rel || info.rootName, reason: err.message, stage: err.stage });
    } else {
      if (err instanceof TransferFatalError && !state.fatal) {
        state.fatal = err;
        state.controller.abort();
      }
      throw err;
    }
  } finally {
    state.progress.filesDone = 1;
    state.progress.current = null;
    emitProgress(state);
  }
}

async function copyOne(
  state: EngineState,
  entry: TransferManifestEntry,
  sourcePath: string,
  destDir: string,
  destName: string,
  conflict: 'skip' | 'overwrite',
  replaceTarget: boolean,
  cleanupOwnFile: boolean,
): Promise<{ finalPath: string; bytes: number }> {
  const { source, destination, limits, request } = state.opts;
  const rel = entry.rel || source.baseName(sourcePath);
  checkAbort(state);

  const targetPath = destination.join(destDir, destName);
  // A file that already exists is never overwritten in place: the bytes go to a temporary name of this job's own, so
  // the original survives every failure and cancel until the verified copy is renamed onto it. Only that temporary
  // file is ever removed.
  const uploadName = replaceTarget ? uploadTempNameFor(state.opts.jobId) : destName;
  const uploadPath = destination.join(destDir, uploadName);
  if (replaceTarget && await destination.stat(uploadPath, request.to.jail)) {
    throw new TransferFileError(rel, 'copy', `a file named "${uploadName}" is already in the destination folder; nothing was written`);
  }

  let download;
  try {
    download = await raceAbort(source.openDownload(sourcePath, request.from.jail), state.controller.signal);
  } catch (err) {
    if (err instanceof TransferFatalError || err instanceof TransferCancelled) throw err;
    throw new TransferFileError(rel, 'copy', `the source could not be opened: ${messageOf(err)}`);
  }
  if (download.size !== null && download.size !== entry.size) {
    await download.abort().catch(() => undefined);
    throw new TransferFileError(rel, 'verify', `the source reported ${download.size} bytes, but the manifest says ${entry.size}`);
  }

  let upload;
  try {
    upload = await raceAbort(destination.openUpload(destDir, uploadName, entry.size, replaceTarget ? 'skip' : conflict, request.to.jail), state.controller.signal);
  } catch (err) {
    await download.abort().catch(() => undefined);
    if (err instanceof TransferFatalError || err instanceof TransferCancelled) throw err;
    throw new TransferFileError(rel, 'copy', `the destination could not be opened: ${messageOf(err)}`);
  }

  let wrote = false;
  let skipped = false;
  let committed = false;
  try {
    let relay;
    try {
      relay = await relayStream(download.stream, upload.stream, {
        signal: state.controller.signal,
        expectedBytes: entry.size,
        maxBytes: limits.maxFileBytes,
        onProgress: (chunkBytes) => {
          state.progress.bytesDone += chunkBytes;
          emitProgress(state);
        },
      });
    } catch (err) {
      await upload.abort().catch(() => undefined);
      if (err instanceof TransferCancelled || err instanceof TransferFatalError) throw err;
      if (state.external?.aborted) throw new TransferCancelled();
      throw new TransferFileError(rel, 'copy', `the bytes did not pass through: ${messageOf(err)}`);
    }
    state.relayedHashes.set(entry.rel, relay.sha256);

    try {
      await raceSignal(download.done, state.controller.signal);
    } catch (err) {
      await upload.abort().catch(() => undefined);
      if (err instanceof TransferFatalError || err instanceof TransferCancelled) throw err;
      throw new TransferFileError(rel, 'copy', `the source download failed: ${messageOf(err)}`);
    }

    let uploaded;
    try {
      uploaded = await raceSignal(upload.done(), state.controller.signal);
    } catch (err) {
      await upload.abort().catch(() => undefined);
      if (err instanceof TransferFatalError || err instanceof TransferCancelled) throw err;
      throw new TransferFileError(rel, 'copy', `the destination upload failed: ${messageOf(err)}`);
    }
    if (!uploaded.ok || uploaded.skipped) {
      skipped = !!uploaded.skipped;
      throw new TransferFileError(rel, 'copy', uploaded.skipped ? 'the destination skipped the file' : (uploaded.error ?? 'the destination upload failed'));
    }
    wrote = true;
    const uploadedPath = uploaded.finalPath ?? upload.finalPath;
    const verifyPath = replaceTarget ? uploadPath : uploadedPath;
    const finalPath = replaceTarget ? targetPath : uploadedPath;

    setPhase(state, 'verifying');
    let destinationHash;
    let sourceHash;
    try {
      destinationHash = await raceSignal(destination.hash(verifyPath, request.to.jail), state.controller.signal);
    } catch (err) {
      setPhase(state, 'running');
      if (err instanceof TransferFatalError || err instanceof TransferCancelled) throw err;
      throw new TransferFileError(rel, 'verify', `the destination could not be read back: ${messageOf(err)}`, { createdPath: verifyPath });
    }
    try {
      sourceHash = await raceSignal(source.hash(sourcePath, request.from.jail), state.controller.signal);
    } catch (err) {
      setPhase(state, 'running');
      if (err instanceof TransferFatalError || err instanceof TransferCancelled) throw err;
      throw new TransferFileError(rel, 'verify', `the source could not be read back: ${messageOf(err)}`, { createdPath: verifyPath });
    }
    setPhase(state, 'running');

    if (destinationHash.size !== relay.bytes || destinationHash.sha256 !== relay.sha256) {
      throw new TransferFileError(rel, 'verify', 'the destination file does not match the bytes that passed through the relay', { createdPath: verifyPath });
    }
    if (sourceHash.size !== entry.size || sourceHash.sha256 !== relay.sha256) {
      throw new TransferFileError(rel, 'verify', 'the source changed during the copy (its content no longer matches the relayed bytes)', { createdPath: verifyPath });
    }
    if (sourceHash.modified !== entry.modified) {
      throw new TransferFileError(rel, 'verify', 'the source changed during the copy (its modified time changed)', { createdPath: verifyPath });
    }
    checkAbort(state);

    if (replaceTarget) {
      committed = await commitReplace(state, entry, sourcePath, uploadName, uploadPath, targetPath, relay.sha256);
      state.committed = committed;
    }

    if (request.preserveMtime !== false) {
      if (destination.setMtime) {
        try {
          // Once the rename has started, a cancel must not cut the time fix short: the file is already the new one.
          const setting = destination.setMtime(finalPath, entry.modified, request.to.jail);
          await (committed ? setting : raceSignal(setting, state.controller.signal));
        } catch {
          noteMtime(state, rel);
        }
      } else {
        noteMtime(state, rel);
      }
    }
    state.result.verifiedHashes[entry.rel] = relay.sha256;
    return { finalPath, bytes: relay.bytes };
  } catch (err) {
    await download.abort().catch(() => undefined);
    // The target itself is never removed here. An overwrite only ever wrote the temporary file, and a create target
    // that the upload skipped belongs to somebody else.
    if (cleanupOwnFile && !committed && (wrote || (replaceTarget && !skipped))) {
      await cleanupDestinationFile(state, uploadPath, state.relayedHashes.get(rel));
    }
    throw err;
  }
}

/**
 * Rename the verified temporary file onto the target, atomically replacing it. A MOVE first asks the source port whether
 * it can see that temporary file beside the source: when it can, both server entries reach one storage and the commit
 * would replace the source itself, so deleting the source afterwards would leave no copy.
 *
 * The rename is not interrupted: a cancel is honoured before it, and once it has started the host may already be
 * replacing the target, so its outcome is read back from the target rather than assumed.
 */
async function commitReplace(
  state: EngineState,
  entry: TransferManifestEntry,
  sourcePath: string,
  uploadName: string,
  uploadPath: string,
  targetPath: string,
  sha256: string,
): Promise<boolean> {
  const { destination, request } = state.opts;

  if (request.mode === 'move' && await tempVisibleBesideSource(state, sourcePath, uploadName)) {
    markSameFile(state, 'the source and the destination are the same file, reached through two server entries');
  }

  checkAbort(state);
  try {
    await destination.rename(uploadPath, targetPath, request.to.jail, { replace: true });
    return true;
  } catch (err) {
    if (err instanceof TransferCancelled) throw err;
    // A rename that failed may still have happened (a lost answer, a timeout). Trust the target, not the error.
    if (await targetHasVerifiedBytes(state, targetPath, entry.size, sha256)) {
      state.result.warnings.push('the rename reported an error, but the verified copy is in place at the target');
      // The target may simply have held the same bytes already, so the temporary upload can still be there.
      await cleanupDestinationFile(state, uploadPath, sha256, 'the leftover temporary upload');
      return true;
    }
    if (err instanceof TransferFatalError) throw err;
    throw new TransferFileError(entry.rel, 'copy', `the verified copy could not be renamed onto the target: ${messageOf(err)}`, { createdPath: uploadPath });
  }
}

/**
 * The source port sees the temporary upload beside the source: both names are one file on shared storage. A port that
 * cannot answer is not evidence of two filesystems, so the source is kept and the warning says why.
 */
async function tempVisibleBesideSource(state: EngineState, sourcePath: string, uploadName: string): Promise<boolean> {
  const { source, request } = state.opts;
  try {
    const probe = source.join(source.dirName(sourcePath), uploadName);
    const stat = await raceSignal(source.stat(probe, request.from.jail), state.controller.signal);
    return !!stat;
  } catch (err) {
    if (err instanceof TransferCancelled) throw err;
    markSameFile(state, `could not check whether the source and the destination are the same file (${messageOf(err)})`);
    if (err instanceof TransferFatalError) throw err;
    return true;
  }
}

/** The target already holds exactly the verified bytes, so a rename that reported a failure did commit. */
async function targetHasVerifiedBytes(state: EngineState, targetPath: string, size: number, sha256: string): Promise<boolean> {
  const { destination, request } = state.opts;
  try {
    const stat = await destination.stat(targetPath, request.to.jail);
    if (!stat || stat.kind !== 'file' || stat.size !== size) return false;
    const hash = await destination.hash(targetPath, request.to.jail);
    return hash.size === size && hash.sha256 === sha256;
  } catch {
    return false;
  }
}

function markSameFile(state: EngineState, message: string): void {
  if (state.sameFile) return;
  state.sameFile = true;
  state.result.warnings.push(`${message}; the source was kept`);
}

/** The cleanup delete also needs a content hash: `delete_verified` refuses a file without one. */
async function hashedRef(port: TransferPort, path: string, rel: string, jail?: string): Promise<TransferFileRef | null> {
  try {
    const hash = await port.hash(path, jail);
    return { rel, size: hash.size, modified: hash.modified, sha256: hash.sha256 };
  } catch {
    return null;
  }
}

/**
 * A copy that is discarded (a cancel, a failed file, a lost worker or a failed rename) must never leave a file listed as
 * verified: the staged bytes are removed, so no source file may later be deleted on the strength of that list.
 */
function discardVerified(state: EngineState): void {
  state.result.verifiedRels = [];
  state.result.verifiedHashes = {};
}

async function cleanupStaging(state: EngineState, staging: string, created: Array<{ rel: string; path: string }>, manifest: TransferManifest): Promise<void> {
  const { destination, request } = state.opts;
  discardVerified(state);
  const files: TransferFileRef[] = [];
  let dirs = ['', ...manifest.entries.filter(e => e.kind === 'dir').map(e => e.rel)];
  try {
    // List what actually reached staging, so a file that failed after its upload is removed too. Deletion is still
    // one exact path at a time, never a recursive remove.
    const actual = await destination.tree(staging, request.to.jail);
    for (const entry of actual.entries.filter(e => e.kind === 'file')) {
      const ref = await hashedRef(destination, destination.join(staging, entry.rel), entry.rel, request.to.jail)
        ?? (state.relayedHashes.has(entry.rel)
          ? { rel: entry.rel, size: entry.size, modified: entry.modified, sha256: state.relayedHashes.get(entry.rel) }
          : null);
      if (ref) files.push(ref);
      else state.result.warnings.push(`could not hash staging item "${entry.rel}" before removing it`);
    }
    dirs = ['', ...actual.entries.filter(e => e.kind === 'dir').map(e => e.rel)];
  } catch (err) {
    state.result.warnings.push(`could not list the staging folder before removing it: ${messageOf(err)}`);
    for (const item of created) {
      try {
        const stat = await destination.stat(item.path, request.to.jail);
        if (stat && stat.kind === 'file') {
          const ref = await hashedRef(destination, item.path, item.rel, request.to.jail)
            ?? (state.relayedHashes.has(item.rel)
              ? { rel: item.rel, size: stat.size, modified: stat.modified, sha256: state.relayedHashes.get(item.rel) }
              : null);
          if (ref) files.push(ref);
          else state.result.warnings.push(`could not hash staging item "${item.rel}" before removing it`);
        }
      } catch (statErr) {
        state.result.warnings.push(`could not inspect staging item "${item.rel}": ${messageOf(statErr)}`);
      }
    }
  }
  dirs.sort((a, b) => depth(b) - depth(a));
  try {
    const result = await destination.deleteVerified(staging, files, dirs, request.to.jail);
    if (result.failed.length || result.skipped.length) {
      const left = result.failed.length + result.skipped.length;
      state.result.warnings.push(`the staging folder was not fully removed (${left} item${left === 1 ? '' : 's'} left under ${staging})`);
      await noteLeftover(state, {
        serverId: request.to.serverId,
        path: staging,
        reason: `${left} item${left === 1 ? '' : 's'} could not be removed from the staging folder`,
      });
    } else {
      await clearLeftover(state, request.to.serverId, staging);
    }
  } catch (err) {
    state.result.warnings.push(`the staging folder could not be removed: ${messageOf(err)}`);
    await noteLeftover(state, {
      serverId: request.to.serverId,
      path: staging,
      reason: `the staging folder could not be removed: ${messageOf(err)}`,
    });
  }
}

/**
 * Remove the one file a failed copy wrote: the temporary upload of an overwrite, or the new target of a create.
 * The caller only passes a path this job created, so a file already at the destination is never touched.
 */
async function cleanupDestinationFile(state: EngineState, path: string, expectedSha?: string, label = 'the failed destination file'): Promise<void> {
  const { destination, request } = state.opts;
  discardVerified(state);
  try {
    const stat = await destination.stat(path, request.to.jail);
    if (stat && stat.kind === 'file') {
      const ref = await hashedRef(destination, path, '', request.to.jail)
        ?? (expectedSha ? { rel: '', size: stat.size, modified: stat.modified, sha256: expectedSha } : null);
      if (!ref) {
        state.result.warnings.push(`${label} could not be hashed for removal: ${path}`);
      } else {
        const result = await destination.deleteVerified(path, [ref], [], request.to.jail);
        if (result.failed.length || result.skipped.length) {
          state.result.warnings.push(`${label} could not be removed: ${path}`);
        }
      }
    }
  } catch (err) {
    state.result.warnings.push(`${label} could not be removed: ${messageOf(err)}`);
  }
}

async function deleteMoveSource(state: EngineState, info: PreflightInfo): Promise<void> {
  const { source, request } = state.opts;
  if (!state.result.verified) {
    state.result.sourceKept = true;
    return;
  }
  if (state.sameFile) {
    // Two server entries reach one storage: the verified copy is the source, so deleting it would leave nothing.
    state.result.sourceKept = true;
    return;
  }
  if (state.committed && state.external?.aborted) {
    // The rename may already have replaced the target, so the job cannot report "cancelled, the source was not changed".
    // The verified copy is in place; keep the source and finish.
    state.result.sourceKept = true;
    return;
  }
  if (state.external?.aborted) throw new TransferCancelled();
  setPhase(state, 'deleting');
  const files = fileRefs(info.manifest).map(file => ({ ...file, sha256: state.result.verifiedHashes[file.rel] }));
  const dirs = info.manifest.kind === 'dir'
    ? ['', ...info.manifest.entries.filter(e => e.kind === 'dir').map(e => e.rel)].sort((a, b) => depth(b) - depth(a))
    : [];

  // Two server entries can reach one storage, so the verified copy may be the source. Prove they are different now,
  // with a live probe: never trust the transfer-time record (an old job has none).
  const destinationRoot = state.result.destinationRoot ?? info.targetPath;
  const probe = new SameStorageProbe({
    source, destination: state.opts.destination, sourceJail: request.from.jail, destinationJail: request.to.jail,
  });
  let same: SameStorageItems;
  try {
    same = await probe.findSameItems(
      request.from.path, destinationRoot, files, dirs, info.manifest.kind === 'file' ? 'file' : 'dir',
    );
  } catch (err) {
    state.result.sourceKept = true;
    const reason = `the source was kept: the source and the destination could not be proven different (${messageOf(err)})`;
    state.result.deleteSkipped = [
      ...files.map(file => ({ rel: file.rel, reason })),
      ...dirs.map(rel => ({ rel, reason })),
    ];
    state.result.warnings.push(reason);
    return;
  }
  const sameSkipped = [
    ...Array.from(same.files, rel => ({ rel, reason: SAME_FILE_REASON })),
    ...Array.from(same.dirs, rel => ({ rel, reason: SAME_FOLDER_REASON })),
  ];
  const filesToDelete = files.filter(file => !same.files.has(file.rel));
  const dirsToDelete = dirs.filter(rel => !same.dirs.has(rel));
  if (sameSkipped.length) {
    state.result.warnings.push('the source and the destination are the same file or folder, reached through two server entries; the source was kept');
  }

  try {
    const result = filesToDelete.length || dirsToDelete.length
      ? await source.deleteVerified(request.from.path, filesToDelete, dirsToDelete, request.from.jail)
      : { deleted: [], skipped: [], failed: [] };
    const skipped = [...sameSkipped, ...result.skipped];
    state.result.deleteSkipped = skipped;
    state.result.deleteFailed = result.failed;
    state.result.deleted = result.deleted;
    const fileRels = new Set(files.map(f => f.rel));
    state.result.moved = result.deleted.filter(rel => fileRels.has(rel)).length;
    state.result.sourceKept = result.deleted.length < files.length + dirs.length || skipped.length > 0 || result.failed.length > 0;
    for (const entry of skipped) state.result.skipped.push({ rel: entry.rel, reason: entry.reason, stage: 'delete' });
    for (const failed of result.failed) state.result.failed.push({ rel: failed.rel, reason: failed.reason, stage: 'delete' });
    if (result.failed.length) {
      state.result.warnings.push('the copy was verified, but some source items could not be deleted; they are kept');
    }
  } catch (err) {
    if (err instanceof TransferCancelled) throw err;
    state.result.sourceKept = true;
    state.result.failed.push({ rel: '', reason: `the source could not be deleted: ${messageOf(err)}`, stage: 'delete' });
  }
}

