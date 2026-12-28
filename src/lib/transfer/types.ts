/**
 * The cross-server transfer contract.
 *
 * Bytes always travel host A -> SSH -> Bosun -> SSH -> host B. The browser only sends a small JSON command and polls
 * a short status document, so a Cloudflare tunnel's request-body limit never applies to the file data.
 *
 * A `TransferPort` is one side of a transfer: one server on one platform. The engine only uses this interface, so the
 * safety rules can be tested against in-memory fakes and the real adapter can be replaced without touching the engine.
 */

export type TransferMode = 'copy' | 'move';
export type TransferConflict = 'skip' | 'overwrite' | 'rename';
export type TransferStatus = 'queued' | 'running' | 'verifying' | 'deleting' | 'done' | 'failed' | 'cancelled';

/**
 * Which account a manual source delete runs as. `widget` is the File Manager's ordinary shell account (the default);
 * `service` is the privileged service account, and only the explicit retry may ask for it.
 */
export type DeleteSourceAccount = 'widget' | 'service';

/** The options a verified delete may carry. Only the manual delete-source route passes `account`. */
export interface TransferDeleteOptions {
  account?: DeleteSourceAccount;
}

export type TransferEntryKind = 'file' | 'dir' | 'link' | 'other';

/** One item below the transfer root. `rel` is always '/'-separated and relative to the root; '' names the root itself. */
export interface TransferManifestEntry {
  rel: string;
  kind: TransferEntryKind;
  /** Bytes for a file; 0 for a directory, link or special file. */
  size: number;
  /** Epoch seconds, as the File Manager reports it. */
  modified: number;
  /** A folder the host could not read. The manifest is incomplete, so the transfer must be refused. */
  unreadable?: boolean;
}

export interface TransferManifest {
  root: string;
  kind: 'file' | 'dir';
  entries: TransferManifestEntry[];
  /** Regular files only. */
  files: number;
  /** Bytes in regular files only. */
  bytes: number;
  /** The source listing was cut short, so the manifest is not the whole tree. The transfer is refused. */
  truncated: boolean;
}

export interface TransferFileRef {
  rel: string;
  size: number;
  modified: number;
  /**
   * The SHA-256 the copy verified for this file. `delete_verified` re-reads the file and refuses to delete it when
   * the hash is missing or no longer matches; a move never falls back to size and modified time alone.
   */
  sha256?: string;
}

export interface TransferDeleteResult {
  deleted: string[];
  skipped: Array<{ rel: string; reason: string }>;
  failed: Array<{ rel: string; reason: string }>;
}

export interface TransferDownloadSession {
  /** The file's bytes. The engine reads it with backpressure. */
  stream: import('stream').Readable;
  /** The size the host reported before the bytes, when it did. The engine still uses the manifest size. */
  size: number | null;
  name: string;
  /** Stop the remote script and close the channel. Safe to call twice. */
  abort: () => Promise<void>;
  /** Resolves when the remote script ended. It may reject on a stream error; the engine also listens to `stream`. */
  done: Promise<void>;
}

export interface TransferUploadSession {
  /** The destination file's bytes. The engine writes it with backpressure, then calls `done()`. */
  stream: import('stream').Writable;
  /** The path the upload script will use after its temp-file-and-rename. */
  finalPath: string;
  /** Finish stdin and wait for the script. A failed script resolves `ok: false`; it does not throw for a normal refusal. */
  done: () => Promise<{ ok: boolean; error?: string; skipped?: boolean; finalPath?: string }>;
  /** Stop the remote script and close the channel. Safe to call twice. */
  abort: () => Promise<void>;
}

/**
 * One server's view of the files. `tree` reports links and special files; the engine never follows or copies them.
 * Every path argument is native to the host; `rel` values are '/'-separated and this port maps them with `join`.
 */
export interface TransferPort {
  /** The server this port acts on. */
  readonly serverId: string;
  /** The OS package id (linux, windows, freebsd, ...). */
  readonly platform: string;
  /** 'posix' or 'powershell'; name rules and separators follow it. */
  readonly family: 'posix' | 'powershell' | string;
  /** Windows and other case-insensitive filesystems compare names without case. */
  readonly caseInsensitive: boolean;
  /** '/' on POSIX, '\\' on Windows. */
  readonly separator: '/' | '\\';
  /** Longest accepted full path on this destination. */
  readonly maxPathLength: number;

  /** The whole tree below `path` (or the file itself), as a manifest. Links are reported, never followed. */
  tree(path: string, jail?: string): Promise<TransferManifest>;
  /** Open a file for reading through the relay. */
  openDownload(path: string, jail?: string): Promise<TransferDownloadSession>;
  /** Open a destination file for writing through the relay. The adapter's script writes a temp file and renames it. */
  openUpload(dir: string, name: string, declaredSize: number, conflict: TransferConflict, jail?: string): Promise<TransferUploadSession>;
  /** Re-read a file from this host's disk and hash it. */
  hash(path: string, jail?: string): Promise<{ size: number; sha256: string; modified: number }>;
  /** Create one directory. The parent must exist. */
  mkdir(path: string, jail?: string): Promise<void>;
  /**
   * Rename an item inside its current parent. The destination must not exist, except with `opts.replace`, which
   * atomically replaces one existing regular file (the final step of an overwrite, after the copy verified).
   */
  rename(from: string, to: string, jail?: string, opts?: { replace?: boolean }): Promise<void>;
  /**
   * Optional: called during preflight when an existing file would be replaced. A port whose host package cannot do that
   * throws a `TransferPreflightError`, so the transfer is refused before any byte moves instead of after the copy.
   */
  assertCanReplace?(): void;
  /** Stat one item, or null when it does not exist. */
  stat(path: string, jail?: string): Promise<{ kind: TransferEntryKind; size: number; modified: number } | null>;
  /**
   * List one directory and throw when it cannot be read. The contents are not used; this is a positive control for a
   * marker lookup that answered "absent", so an account that cannot enter the folder is not mistaken for a different
   * storage location. A truncated listing still proves the folder is readable.
   */
  list(path: string, jail?: string): Promise<void>;
  /** Free bytes on the filesystem holding `dir`. */
  freeSpace(dir: string, jail?: string): Promise<number>;
  /**
   * Delete only the named files, each by its exact path, after re-checking size and modified time. Then remove the named
   * directories that are empty. `dirs` may include '' to remove `base` itself. Never recursive, never follows links.
   * `opts.account` selects the service-account variant of the action; only the explicit manual delete passes it.
   */
  deleteVerified(base: string, files: TransferFileRef[], dirs: string[], jail?: string, opts?: TransferDeleteOptions): Promise<TransferDeleteResult>;
  /** Optional: set a file's modified time (epoch seconds). When absent, the result records mtimeNotPreserved. */
  setMtime?(path: string, modified: number, jail?: string): Promise<void>;

  /** Native join of a directory and a '/'-separated relative path ('' returns the directory). */
  join(dir: string, rel: string): string;
  /** The last component of a native path; '' for a root. */
  baseName(path: string): string;
  /** The parent of a native path. */
  dirName(path: string): string;
}

export interface TransferRequest {
  from: { serverId: string; path: string; jail?: string };
  to: { serverId: string; dir: string; jail?: string };
  mode: TransferMode;
  conflict: TransferConflict;
  /** Default true. When the port cannot set a modified time, the result lists the files. */
  preserveMtime?: boolean;
}

export interface TransferProgress {
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  current: string | null;
}

export interface TransferIssue {
  rel: string;
  reason: string;
  stage?: 'copy' | 'verify' | 'delete';
  /** A machine-readable reason when the cause is a known condition, e.g. `PACKAGE_OUTDATED`. */
  code?: string;
}

/**
 * A folder the engine created at the destination and did not remove: a copy that stopped (a restart, a lost node, a
 * failed cleanup) leaves the hidden staging folder behind. It holds verified and unverified bytes, so nothing deletes it
 * automatically; the result names it so a person can. `serverId` is the destination server.
 */
export interface TransferLeftover {
  serverId: string;
  path: string;
  reason: string;
}

/** Every leftover sentence starts with this, so a surface can recognise one it already printed. */
export const LEFTOVER_TEXT_PREFIX = 'A partial copy was left at ';

/** The one sentence every surface shows for a leftover; `<server>` is the name when known, else the server id. */
export function leftoverText(leftover: TransferLeftover, serverName?: string | null): string {
  return `${LEFTOVER_TEXT_PREFIX}${leftover.path} on ${serverName || leftover.serverId}; it is safe to delete`;
}

export interface TransferResult {
  /** Every manifest file was copied and all three hashes agreed, and a folder was renamed into place. */
  verified: boolean;
  /** Regular files copied and verified. */
  copied: number;
  /** Source files deleted by an automatic move. */
  moved: number;
  /** Every source item the engine's delete step removed (files and empty folders). */
  deleted: string[];
  /** The rel values of the files whose three hashes agreed, for a later verified-only manual delete. */
  verifiedRels: string[];
  /** The verified SHA-256 of each file in `verifiedRels`, so a later manual delete can re-check the content. */
  verifiedHashes: Record<string, string>;
  skipped: TransferIssue[];
  failed: TransferIssue[];
  /** True unless every manifest item was deleted from the source. */
  sourceKept: boolean;
  sourceRoot: string;
  destinationRoot: string | null;
  bytesCopied: number;
  filesTotal: number;
  bytesTotal: number;
  mtimeNotPreserved: string[];
  mtimeNotPreservedCount: number;
  deleteSkipped: Array<{ rel: string; reason: string }>;
  deleteFailed: Array<{ rel: string; reason: string }>;
  warnings: string[];
  /** Folders this job created at the destination and left behind. Empty when nothing was left. */
  leftovers?: TransferLeftover[];
  /** The final message, also stored in the job row. */
  reason: string;
  /** Set when a manual delete-source action has changed the source. */
  manualDelete?: {
    scope: 'verified' | 'all';
    /** The account the last manual delete ran as; absent means the widget's own account. */
    account?: DeleteSourceAccount;
    deleted: string[];
    skipped: Array<{ rel: string; reason: string }>;
    failed: Array<{ rel: string; reason: string }>;
    /** Items the admin service account already tried and could not remove; the same retry is not offered again. */
    serviceFailed?: string[];
    at: number;
  };
}

export interface TransferJobRecord {
  id: string;
  ownerUserId: string | null;
  from: { serverId: string; path: string; jail?: string };
  to: { serverId: string; dir: string; jail?: string };
  mode: TransferMode;
  conflict: TransferConflict;
  preserveMtime: boolean;
  status: TransferStatus;
  phase: string | null;
  node: string | null;
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
  currentItem: string | null;
  message: string | null;
  result: TransferResult | null;
  manifest: TransferManifest | null;
  cancelRequested: boolean;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface TransferLimits {
  maxBytes: number;
  maxFiles: number;
  maxFileBytes: number;
  maxConcurrent: number;
  streams: number;
  windowsMaxPath: number;
  posixMaxPath: number;
}

export const DEFAULT_TRANSFER_LIMITS: TransferLimits = {
  maxBytes: 200 * 1024 * 1024 * 1024,
  maxFiles: 200_000,
  maxFileBytes: 2 * 1024 * 1024 * 1024,
  maxConcurrent: 3,
  streams: 2,
  windowsMaxPath: 260,
  posixMaxPath: 4096,
};

export class TransferCancelled extends Error {
  constructor(message = 'The transfer was cancelled') {
    super(message);
    this.name = 'TransferCancelled';
  }
}

/** An error that must stop the whole job (a lost SSH connection), not just the current file. */
export class TransferFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransferFatalError';
  }
}

/** One file failed; the engine records it and keeps the source. */
export class TransferFileError extends Error {
  rel: string;
  stage: 'copy' | 'verify';
  createdPath?: string;
  existedBefore?: boolean;
  constructor(rel: string, stage: 'copy' | 'verify', message: string, extra: { createdPath?: string; existedBefore?: boolean } = {}) {
    super(message);
    this.name = 'TransferFileError';
    this.rel = rel;
    this.stage = stage;
    this.createdPath = extra.createdPath;
    this.existedBefore = extra.existedBefore;
  }
}

/** A problem found before any byte moved. The whole request is refused. */
export class TransferPreflightError extends Error {
  problems: string[];
  /** A machine-readable reason for a refusal the person can fix, e.g. `PACKAGE_OUTDATED`. */
  code?: string;
  constructor(problems: string[], code?: string) {
    super(problems.join('; ') || 'The transfer cannot start');
    this.name = 'TransferPreflightError';
    this.problems = problems;
    this.code = code;
  }
}
