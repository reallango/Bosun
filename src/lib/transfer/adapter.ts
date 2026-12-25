/**
 * The real `TransferPort`: the File Manager widget package over the existing widget runtime and SSH stream code.
 *
 * It uses the same code paths as the HTTP routes:
 *  - read-only facts come from File Manager datasets (`tree`, `hash`, `list`),
 *  - changes come from File Manager actions (`mkdir`, `rename`, `delete_verified`, `set_mtime` when present),
 *  - file bytes come from the existing `download`/`upload` stream actions and `openStreamSession`.
 *
 * The new scripts (`tree`, `hash`, `delete_verified`, optionally `set_mtime`) are provided by the File Manager package
 * task that follows this one. Until then a transfer fails with a clear message instead of doing something unsafe.
 */
import { Readable } from 'stream';
import { loadDataset, loadServer, loadWidgetSpec, prepareScriptAction, runScript, type LoadedSpec } from '@/lib/widgets/runtime/execute';
import { prepareStreamAction, parseStreamError, parseStreamHeader, MAX_HEADER_BYTES, streamErrorStatus } from '@/lib/widgets/runtime/stream';
import { openStreamSession } from '@/lib/ssh/stream';
import { findAdapter } from '@/lib/os/registry';
import { absentMessage } from './absent';
import { isPermissionDeniedReason } from './delete-reasons';
import { loadTransferLimits } from './limits';
import { FILES_OVERWRITE_PACKAGE_VERSION, FILES_PACKAGE_ID } from './files-package';
import { TransferPreflightError } from './types';
import type {
  TransferConflict, TransferDeleteOptions, TransferDeleteResult, TransferDownloadSession, TransferEntryKind, TransferFileRef, TransferManifest,
  TransferManifestEntry, TransferPort, TransferUploadSession,
} from './types';

export class TransferPortError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 502, code = 'TRANSFER_PORT') {
    super(message);
    this.name = 'TransferPortError';
    this.status = status;
    this.code = code;
  }
}

/**
 * The native form of a directory. Windows accepts both separators, but every path the engine builds, measures and
 * compares must be one string, so a destination typed as `C:/Backups` becomes `C:\Backups` on a Windows host. On POSIX a
 * backslash is an ordinary character in a file name, so only the powershell family rewrites anything.
 */
export function nativeDir(path: string, separator: '/' | '\\'): string {
  return separator === '\\' ? path.replace(/\//g, '\\') : path;
}

/** Join a '/'-separated `rel` onto a native directory; `''` returns the directory unchanged. */
export function nativeJoin(dir: string, rel: string, separator: '/' | '\\'): string {
  if (!rel) return dir;
  const parts = rel.split('/').filter(Boolean);
  const base = nativeDir(dir, separator);
  const withSeparator = base.endsWith(separator) ? base : `${base}${separator}`;
  return withSeparator + parts.join(separator);
}

export function nativeBaseName(path: string): string {
  const p = path.replace(/[\\/]+$/, '');
  if (!p || p === '.' || /^[A-Za-z]:$/.test(p)) return '';
  const cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return cut < 0 ? p : p.slice(cut + 1);
}

export function nativeDirName(path: string, separator: '/' | '\\'): string {
  const p = nativeDir(path, separator).replace(/[\\/]+$/, '');
  if (!p) return separator;
  if (/^[A-Za-z]:$/.test(p)) return `${p}${separator}`;
  const cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  if (cut < 0) return p;
  if (cut === 0) return separator;
  const parent = p.slice(0, cut);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}${separator}` : parent;
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asKind(value: unknown): TransferEntryKind {
  return value === 'dir' || value === 'file' || value === 'link' || value === 'other' ? value : 'other';
}

/** Exact name bytes travel base64-encoded; the engine keeps '/'-separated strings. */
export function decodeRelB64(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return Buffer.from(value, 'base64').toString('utf8');
}

/**
 * A dataset script that refuses its work (a path outside the jail, a permission failure, a missing path) exits non-zero
 * and prints `{"error":"..."}`. The runtime parses stdout anyway and answers HTTP 200 with `data: {error}`, so the
 * adapter has to treat that payload as a failure; read as a manifest it is an empty tree, and a refused folder then
 * looked like a copy that verified 0 files.
 */
export function datasetError(data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const error = (data as Record<string, unknown>).error;
  if (typeof error !== 'string') return null;
  const message = error.trim();
  return message ? message.slice(0, 500) : null;
}

/** The tree script names each item with rel_b64, so a newline or a non-UTF-8 byte cannot break the JSON. */
export function parseTreeManifest(raw: unknown, fallbackRoot: string): TransferManifest {
  if (!raw || typeof raw !== 'object') throw new TransferPortError('The File Manager tree dataset returned no manifest');
  const data = raw as Record<string, unknown>;
  const entriesRaw = Array.isArray(data.entries) ? data.entries : [];
  const entries: TransferManifestEntry[] = entriesRaw.map(entry => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const rel = decodeRelB64(e.rel_b64) ?? (typeof e.rel === 'string' ? e.rel : '');
    return {
      rel,
      kind: asKind(e.kind),
      size: Math.max(0, asNumber(e.size)),
      modified: asNumber(e.modified),
      ...(e.unreadable === true ? { unreadable: true } : {}),
    };
  });
  const kind = data.kind === 'file' ? 'file' : 'dir';
  const files = entries.filter(e => e.kind === 'file');
  const root = decodeRelB64(data.root_b64) ?? (typeof data.root === 'string' ? data.root : fallbackRoot);
  return {
    root,
    kind,
    entries,
    files: Math.max(0, asNumber(data.files, files.length)),
    bytes: Math.max(0, asNumber(data.bytes, files.reduce((sum, e) => sum + e.size, 0))),
    truncated: data.truncated === true,
  };
}

export function parseHashResult(raw: unknown): { size: number; sha256: string; modified: number } {
  if (!raw || typeof raw !== 'object') throw new TransferPortError('The File Manager hash dataset returned no hash');
  const data = raw as Record<string, unknown>;
  if (typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(data.sha256)) {
    throw new TransferPortError('The File Manager hash dataset did not return a SHA-256 value');
  }
  return { size: Math.max(0, asNumber(data.size)), sha256: data.sha256.toLowerCase(), modified: asNumber(data.modified) };
}

function decodeDeleted(value: unknown): string | null {
  if (typeof value === 'string') return decodeRelB64(value) ?? value;
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    const rel = decodeRelB64(row.rel_b64);
    if (rel !== null) return rel;
    if (typeof row.rel === 'string') return row.rel;
  }
  return null;
}

function decodeIssueList(value: unknown): Array<{ rel: string; reason: string }> {
  if (!Array.isArray(value)) return [];
  return value.map(item => {
    if (typeof item === 'string') return { rel: decodeRelB64(item) ?? item, reason: '' };
    const row = (item ?? {}) as Record<string, unknown>;
    const rel = decodeRelB64(row.rel_b64) ?? (typeof row.rel === 'string' ? row.rel : '');
    return { rel, reason: typeof row.reason === 'string' ? row.reason : '' };
  });
}

/** The delete script speaks base64 names too, so a hostile name is deleted by its exact bytes. */
export function parseDeleteResult(raw: unknown): TransferDeleteResult {
  const data = (raw ?? {}) as Record<string, unknown>;
  const deleted = Array.isArray(data.deleted)
    ? data.deleted.map(decodeDeleted).filter((v): v is string => v !== null)
    : [];
  return { deleted, skipped: decodeIssueList(data.skipped), failed: decodeIssueList(data.failed) };
}

/** `-` is the base folder itself (rel ''); every other name is base64 of its exact bytes. */
export function encodeDeleteRel(rel: string): string {
  return rel === '' ? '-' : Buffer.from(rel, 'utf8').toString('base64');
}

export function deleteFileLine(file: TransferFileRef): string {
  const size = Number.isFinite(file.size) ? Math.max(0, Math.trunc(file.size)) : 0;
  const modified = Number.isFinite(file.modified) ? Math.max(0, Math.trunc(file.modified)) : 0;
  // The fourth field is the verified content hash. An empty field makes the script refuse the file; it never falls
  // back to size and modified time alone.
  return `${encodeDeleteRel(file.rel)}\t${size}\t${modified}\t${file.sha256 ?? ''}`;
}

/** A text action parameter holds 65536 characters and 2000 lines, so a big move is split into several calls. */
export const DELETE_PARAM_MAX_BYTES = 48 * 1024;
export const DELETE_PARAM_MAX_LINES = 2000;

export function chunkDeleteLines(lines: string[]): string[] {
  const batches: string[] = [];
  let current: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (current.length && (bytes + 1 + lineBytes > DELETE_PARAM_MAX_BYTES || current.length >= DELETE_PARAM_MAX_LINES)) {
      batches.push(current.join('\n'));
      current = [];
      bytes = 0;
    }
    bytes += lineBytes + (current.length ? 1 : 0);
    current.push(line);
  }
  if (current.length) batches.push(current.join('\n'));
  return batches;
}


/** Only a request that names a jail overrides the File Manager action's own default. */
function jailArg(jail?: string): Record<string, string> {
  return jail ? { jail } : {};
}

function lastJson(text: string): unknown {
  const line = text.trim().split('\n').reverse().find(l => l.trim().startsWith('{') || l.trim().startsWith('['));
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

function actionOf(loaded: LoadedSpec, id: string) {
  return loaded.spec.actions.find(a => a.id === id);
}

function datasetOf(loaded: LoadedSpec, id: string) {
  return loaded.spec.datasets?.[id];
}

class FilesTransferPort implements TransferPort {
  readonly serverId: string;
  readonly platform: string;
  readonly family: 'posix' | 'powershell';
  readonly caseInsensitive: boolean;
  readonly separator: '/' | '\\';
  readonly maxPathLength: number;
  /** Whether the installed package's `rename` action can replace an existing file (1.6.4 and later). */
  readonly renameReplaces: boolean;
  setMtime?: (path: string, modified: number, jail?: string) => Promise<void>;
  private loaded: LoadedSpec;

  constructor(serverId: string, platform: string, loaded: LoadedSpec, limits: { windowsMaxPath: number; posixMaxPath: number }) {
    this.serverId = serverId;
    this.platform = platform;
    this.loaded = loaded;
    const adapter = findAdapter(platform);
    this.family = adapter?.family === 'powershell' ? 'powershell' : 'posix';
    this.caseInsensitive = this.family === 'powershell';
    this.separator = this.family === 'powershell' ? '\\' : '/';
    this.maxPathLength = this.family === 'powershell' ? limits.windowsMaxPath : limits.posixMaxPath;
    this.renameReplaces = !!loaded.spec.scripts?.rename?.params?.overwrite;
    if (actionOf(loaded, 'set_mtime')) {
      this.setMtime = async (path, modified, jail) => {
        await this.runActionJson('set_mtime', { path, modified: String(modified), jail: jail ?? '' });
      };
    }
  }

  private async datasetJson(id: string, args: Record<string, unknown>): Promise<unknown> {
    if (!datasetOf(this.loaded, id)) throw new TransferPortError(`The File Manager package does not provide the "${id}" dataset; update the package`, 409, 'PACKAGE_OUTDATED');
    const { data } = await loadDataset(this.serverId, this.loaded, id, args, { fresh: true });
    const failure = datasetError(data);
    if (failure) throw new TransferPortError(failure, 502, 'TRANSFER_DATASET_FAILED');
    return data;
  }

  private async actionJson(id: string, args: Record<string, unknown>): Promise<unknown> {
    const action = actionOf(this.loaded, id);
    if (!action) throw new TransferPortError(`The File Manager package does not provide the "${id}" action; update the package`, 409, 'PACKAGE_OUTDATED');
    return this.runActionJson(id, args);
  }

  private async runActionJson(id: string, args: Record<string, unknown>): Promise<unknown> {
    const action = actionOf(this.loaded, id);
    if (!action) throw new TransferPortError(`The File Manager package does not provide the "${id}" action`, 409, 'PACKAGE_OUTDATED');
    const prepared = await prepareScriptAction(this.serverId, this.loaded, action, args, null);
    const result = await runScript(this.serverId, this.loaded, prepared.scriptId, prepared.args, {
      credentials: prepared.credentials,
    });
    if (result.protocol.error) throw new TransferPortError(result.protocol.error, 502, 'TRANSFER_ACTION_FAILED');
    if (!result.success) {
      const line = result.stderr.trim().split('\n').pop() || result.stdout.trim().split('\n').pop() || `the "${id}" action failed`;
      throw new TransferPortError(line.slice(0, 500), 502, 'TRANSFER_ACTION_FAILED');
    }
    const payload = lastJson(result.stdout);
    const failure = datasetError(payload);
    if (failure) throw new TransferPortError(failure, 502, 'TRANSFER_ACTION_FAILED');
    return payload;
  }

  /** Prefer a dataset, then an action of the same name. */
  private async readJson(id: string, args: Record<string, unknown>): Promise<unknown> {
    if (datasetOf(this.loaded, id)) return this.datasetJson(id, args);
    return this.actionJson(id, args);
  }

  async tree(path: string, jail?: string): Promise<TransferManifest> {
    const raw = await this.readJson('tree', { path, ...jailArg(jail) });
    return parseTreeManifest(raw, path);
  }

  async hash(path: string, jail?: string): Promise<{ size: number; sha256: string; modified: number }> {
    const raw = await this.readJson('hash', { path, ...jailArg(jail) });
    return parseHashResult(raw);
  }

  async list(path: string, jail?: string): Promise<void> {
    await this.readJson('list', { path, ...jailArg(jail) });
  }

  async stat(path: string, jail?: string): Promise<{ kind: TransferEntryKind; size: number; modified: number } | null> {
    const parent = this.dirName(path);
    const name = this.baseName(path);
    if (!name) return { kind: 'dir', size: 0, modified: 0 };
    let raw: unknown;
    try {
      raw = await this.readJson('list', { path: parent, ...jailArg(jail) });
    } catch (err) {
      // The engine asks about a name that may not exist yet (the copy target, a rename candidate). A parent that is
      // missing or is not a folder means the item is absent; a path outside the jail or a permission failure must not
      // look absent, or the engine would treat a refused folder as an empty one.
      if (err instanceof TransferPortError && absentMessage(err.message)) return null;
      // A network logon may be refused the parent while the item itself is reachable (C:\Users\Public is such a
      // parent). The scripts then answer from the item's own resolved path; every refusal they keep stays a refusal.
      if (err instanceof TransferPortError && isPermissionDeniedReason(err.message)) return this.statDirect(path, jail);
      throw err;
    }
    const data = (raw ?? {}) as Record<string, unknown>;
    const items = Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      const row = (item ?? {}) as Record<string, unknown>;
      // The listing carries the exact name bytes in name_b64; `name` is the display form and may be sanitised.
      const exact = decodeRelB64(row.name_b64);
      const rowName = exact ?? (typeof row.name === 'string' ? row.name : '');
      if (!rowName) continue;
      if (this.caseInsensitive ? rowName.toLowerCase() === name.toLowerCase() : rowName === name) {
        return { kind: asKind(row.kind), size: Math.max(0, asNumber(row.size)), modified: asNumber(row.modified) };
      }
    }
    // The listing is capped (6000 entries or the output budget). A missing name in a truncated listing may simply be
    // past the cap, so never answer "absent" from it: ask about the exact path instead. The hash dataset already exists
    // in File Manager 1.6.2 and reads one path, so no new script is needed.
    if (data.truncated === true) return this.statDirect(path, jail);
    return null;
  }

  /** One direct lookup, for a name a truncated listing did not cover or one whose parent the account may not open.
   * Success is a regular file; a folder, a link and a definite absence are distinct answers, and anything else stays
   * an error. */
  private async statDirect(path: string, jail?: string): Promise<{ kind: TransferEntryKind; size: number; modified: number } | null> {
    try {
      const hash = await this.hash(path, jail);
      return { kind: 'file', size: hash.size, modified: hash.modified };
    } catch (err) {
      if (err instanceof TransferPortError) {
        if (/symbolic link|is a link|junction/i.test(err.message)) return { kind: 'link', size: 0, modified: 0 };
        if (/is a folder|is a directory/i.test(err.message)) return { kind: 'dir', size: 0, modified: 0 };
        if (absentMessage(err.message)) return null;
      }
      throw err;
    }
  }

  async freeSpace(dir: string, jail?: string): Promise<number> {
    const raw = await this.datasetJson('list', { path: dir, ...jailArg(jail) });
    const data = (raw ?? {}) as Record<string, unknown>;
    const free = Number(data.free);
    if (!Number.isFinite(free)) {
      throw new TransferPortError('The host did not report free space for the destination');
    }
    return Math.max(0, free);
  }

  async mkdir(path: string, jail?: string): Promise<void> {
    const parent = this.dirName(path);
    const name = this.baseName(path);
    if (!name) throw new TransferPortError(`"${path}" is a root, not a folder to create`);
    await this.actionJson('mkdir', { dir: parent, name, ...jailArg(jail) });
  }

  assertCanReplace(): void {
    if (this.renameReplaces) return;
    throw new TransferPreflightError([
      `The File Manager package on the destination server is older than ${FILES_OVERWRITE_PACKAGE_VERSION} and cannot replace an existing file. Update the File Manager package to ${FILES_OVERWRITE_PACKAGE_VERSION} on the Packages page, then start the transfer again`,
    ], 'PACKAGE_OUTDATED');
  }

  async rename(from: string, to: string, jail?: string, opts?: { replace?: boolean }): Promise<void> {
    // A rename stays inside one folder. On a case-insensitive host the two parents may differ only by case.
    const fromDir = this.dirName(from);
    const toDir = this.dirName(to);
    const sameFolder = this.caseInsensitive ? fromDir.toLowerCase() === toDir.toLowerCase() : fromDir === toDir;
    if (!sameFolder) {
      throw new TransferPortError('A rename must stay inside one folder');
    }
    const name = this.baseName(to);
    if (!name) throw new TransferPortError(`"${to}" has no name`);
    if (opts?.replace && !this.renameReplaces) {
      throw new TransferPortError(`The File Manager package is older than ${FILES_OVERWRITE_PACKAGE_VERSION} and cannot replace a file; update it on the Packages page`, 409, 'PACKAGE_OUTDATED');
    }
    const args: Record<string, unknown> = { path: from, to: name, ...jailArg(jail) };
    if (opts?.replace) args.overwrite = 'true';
    await this.actionJson('rename', args);
  }

  async deleteVerified(base: string, files: TransferFileRef[], dirs: string[], jail?: string, opts?: TransferDeleteOptions): Promise<TransferDeleteResult> {
    // The service variant is the same script, run as the privileged account: the package declares its own `as`, so the
    // runtime supplies the service credentials. Only the explicit manual delete passes `account: 'service'`.
    const actionId = opts?.account === 'service' ? 'delete_verified_service' : 'delete_verified';
    const deleted: string[] = [];
    const skipped: Array<{ rel: string; reason: string }> = [];
    const failed: Array<{ rel: string; reason: string }> = [];
    const merge = (result: TransferDeleteResult): void => {
      deleted.push(...result.deleted);
      skipped.push(...result.skipped);
      failed.push(...result.failed);
    };
    // Files first, then the folders (the engine sends them deepest first). A text parameter cannot hold a whole
    // 200000-file move, so each side is split into calls that fit; an item failure still never stops the others.
    for (const batch of chunkDeleteLines(files.map(deleteFileLine))) {
      merge(parseDeleteResult(await this.readJson(actionId, {
        base,
        files: batch,
        dirs: '',
        ...jailArg(jail),
      })));
    }
    for (const batch of chunkDeleteLines(dirs.map(encodeDeleteRel))) {
      merge(parseDeleteResult(await this.readJson(actionId, {
        base,
        files: '',
        dirs: batch,
        ...jailArg(jail),
      })));
    }
    return { deleted, skipped, failed };
  }

  async openDownload(path: string, jail?: string): Promise<TransferDownloadSession> {
    const action = actionOf(this.loaded, 'download');
    if (!action) throw new TransferPortError('The File Manager package has no download action', 409, 'PACKAGE_OUTDATED');
    const prepared = await prepareStreamAction(this.serverId, this.loaded, action, { path, ...jailArg(jail) });
    const session = await openStreamSession(this.serverId, action.as, prepared.command, {
      platform: prepared.platform,
      idleTimeoutMs: prepared.idleTimeoutMs,
      jobId: prepared.jobId,
      stdinPrefix: prepared.stdinPrefix,
      endStdinAfterPrefix: Boolean(prepared.stdinPrefix),
    });

    // The script may print one small header line first (`{"name":...,"size":...}`); everything else is body.
    const iterator = session.stream[Symbol.asyncIterator]();
    let pending = Buffer.alloc(0);
    let first = Buffer.alloc(0);
    let sawNewline = false;
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      pending = Buffer.concat([pending, chunk]);
      const newline = pending.indexOf(0x0a);
      if (newline >= 0) {
        sawNewline = true;
        first = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        break;
      }
      if (pending.length > MAX_HEADER_BYTES) {
        first = pending;
        pending = Buffer.alloc(0);
        break;
      }
    }
    const firstLine = first.toString('utf8');
    const scriptError = parseStreamError(firstLine);
    if (scriptError) {
      void session.kill();
      const { status, code } = streamErrorStatus(scriptError);
      throw new TransferPortError(scriptError.slice(0, 300), status, code);
    }
    const header = parseStreamHeader(firstLine);
    const prefix = header ? Buffer.alloc(0) : (sawNewline ? Buffer.concat([first, Buffer.from('\n'), pending]) : first);
    if (!header && sawNewline) pending = Buffer.alloc(0);
    const body = Readable.from((async function* () {
      if (prefix.length) yield prefix;
      if (pending.length) yield pending;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      }
    })());
    body.on('error', () => { void session.kill(); });
    const done = session.done.then(end => {
      if (end.timedOut) throw new TransferPortError('The download stalled: the host stopped answering', 504, 'STREAM_TIMEOUT');
      if (end.aborted) throw new TransferPortError('The download was cancelled', 408, 'STREAM_ABORTED');
      if (end.exitCode !== 0) throw new TransferPortError(`The download script failed (exit ${end.exitCode})`, 502, 'STREAM_FAILED');
    });
    done.catch(() => undefined);
    return {
      stream: body,
      size: header?.size ?? null,
      name: header?.name || prepared.name,
      abort: async () => { body.destroy(); await session.kill(); },
      done,
    };
  }

  async openUpload(dir: string, name: string, declaredSize: number, conflict: TransferConflict, jail?: string): Promise<TransferUploadSession> {
    const action = actionOf(this.loaded, 'upload');
    if (!action) throw new TransferPortError('The File Manager package has no upload action', 409, 'PACKAGE_OUTDATED');
    const prepared = await prepareStreamAction(this.serverId, this.loaded, action, {
      dir,
      name,
      ...jailArg(jail),
      overwrite: conflict === 'overwrite' ? 'true' : 'false',
      conflict: conflict === 'rename' ? 'keepboth' : '',
      expected_bytes: String(declaredSize),
    }, { declaredSize });
    const session = await openStreamSession(this.serverId, action.as, prepared.command, {
      platform: prepared.platform,
      idleTimeoutMs: prepared.idleTimeoutMs,
      jobId: prepared.jobId,
      stdinPrefix: prepared.stdinPrefix,
    });
    let stdout = '';
    session.stream.on('data', (chunk: Buffer) => {
      session.touch();
      if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8');
    });
    const finalPath = this.join(dir, name);
    return {
      stream: session.stream,
      finalPath,
      done: async () => {
        if (!session.stream.destroyed && !session.stream.writableEnded) session.stream.end();
        const end = await session.done;
        const result = lastJson(stdout) as Record<string, unknown> | null;
        if (end.timedOut) return { ok: false, error: 'The upload stalled: the host stopped answering' };
        if (end.aborted) return { ok: false, error: 'The upload was cancelled' };
        if (end.exitCode !== 0) {
          const message = (result && typeof result.error === 'string' ? result.error : '') || stdout.trim().split('\n').pop() || 'The upload failed';
          return { ok: false, error: message.slice(0, 500) };
        }
        if (result && result.skipped === true) return { ok: true, skipped: true, finalPath };
        return { ok: true, finalPath: typeof result?.path === 'string' ? result.path : finalPath };
      },
      abort: async () => { await session.kill(); },
    };
  }

  join(dir: string, rel: string): string {
    return nativeJoin(dir, rel, this.separator);
  }

  baseName(path: string): string {
    return nativeBaseName(path);
  }

  dirName(path: string): string {
    return nativeDirName(path, this.separator);
  }
}

/** Build the File Manager-backed port for one server. */
export async function createFilesTransferPort(serverId: string): Promise<TransferPort> {
  const loaded = await loadWidgetSpec(FILES_PACKAGE_ID);
  if (!loaded) throw new TransferPortError('The File Manager widget package is not installed on this Bosun', 409, 'FILES_PACKAGE_MISSING');
  const server = await loadServer(serverId);
  const limits = await loadTransferLimits();
  return new FilesTransferPort(server.id, server.platform, loaded, limits);
}
