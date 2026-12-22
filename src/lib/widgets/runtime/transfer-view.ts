/**
 * The File Manager's view of a cross-server transfer: what the picker offers, what a selection may be transferred, how a
 * finished job reads, and when the explicit source delete may be offered. Kept apart from React so every wording rule is
 * testable; nothing here talks to the API or reads a file.
 */
import { LEFTOVER_TEXT_PREFIX, leftoverText } from '@/lib/transfer/types';
import { isPermissionDeniedReason } from '@/lib/transfer/delete-reasons';
import type {
  DeleteSourceAccount, TransferConflict, TransferIssue, TransferMode, TransferProgress, TransferResult, TransferStatus,
} from '@/lib/transfer/types';
import {
  DRIVES_PATH, formatBytes, isDrivesPath, linkBadge, pathProblem, WINDOWS_STYLE,
  type FileItem, type FileRoot, type PathStyle,
} from './files';

/** A finished job's result as `GET /api/transfers` returns it: the stored hashes stay on the server. */
export type TransferResultView = Omit<TransferResult, 'verifiedHashes'>;

/** One transfer as the list and detail routes return it (`transferView` in the store). */
export interface TransferView {
  id: string;
  ownerUserId: string | null;
  from: { serverId: string; path: string; jail?: string };
  to: { serverId: string; dir: string; jail?: string };
  mode: TransferMode;
  conflict: TransferConflict;
  preserveMtime: boolean;
  status: TransferStatus;
  phase: string | null;
  progress: TransferProgress;
  message: string | null;
  result: TransferResultView | null;
  cancelRequested: boolean;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  deleteSourceAvailable: boolean;
}

/** A File Manager placement that may receive a transfer. */
export interface TransferDestination {
  serverId: string;
  name: string;
  instanceId: string;
}

/** One placement as `GET /api/widgets/instances?type=files` names it. */
export interface WidgetInstanceLike {
  id: string;
  widget_type?: string;
  server_id: string;
  server_name?: string | null;
  dashboard_id?: string | null;
  dashboard_name?: string | null;
}

/** The exact sentence a move shows; it must never promise deletion before the content was verified. */
export const MOVE_SAFETY_TEXT =
  'The original is deleted only after every file is verified by content; if anything is in doubt the original stays.';

/** What every conflict policy does to an existing folder, which is never replaced in place. */
export const FOLDER_NEVER_REPLACED_TEXT =
  'Folders are never replaced in place: an existing folder is skipped or the new folder gets a different name.';

export const ACTIVE_TRANSFER_STATUSES: TransferStatus[] = ['queued', 'running', 'verifying', 'deleting'];

export function isActiveTransfer(status: TransferStatus): boolean {
  return ACTIVE_TRANSFER_STATUSES.includes(status);
}

/**
 * The servers a transfer may target: another server with a File Manager placement the caller may write to. One entry per
 * server, named after the server, even when it places the widget on several dashboards.
 */
export function transferDestinations(
  instances: readonly WidgetInstanceLike[],
  opts: { sourceServerId: string; canWrite: (serverId: string) => boolean },
): TransferDestination[] {
  const byServer = new Map<string, TransferDestination>();
  for (const instance of instances) {
    const serverId = String(instance.server_id ?? '');
    if (!serverId || serverId === opts.sourceServerId) continue;
    if (!opts.canWrite(serverId)) continue;
    if (byServer.has(serverId)) continue;
    const name = instance.server_name?.trim() || `Server ${serverId.slice(0, 8)}`;
    byServer.set(serverId, { serverId, name, instanceId: instance.id });
  }
  return Array.from(byServer.values()).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.serverId < b.serverId ? -1 : 1));
}

/**
 * Why this selection cannot be transferred, or null when it can. Links, special files and names that are not valid
 * UTF-8 are refused before the request, because the engine never follows a link and cannot name such a file safely.
 */
export function transferSelectionProblem(items: readonly FileItem[]): string | null {
  if (!items.length) return 'Choose at least one file or folder first.';
  const reasons: string[] = [];
  // The create route is rate limited to 20 actions a minute, and each selected item is one job.
  if (items.length > 20) {
    reasons.push('Choose at most 20 items at a time; the transfer API starts at most 20 jobs a minute. To transfer more, select the folder that contains them.');
  }
  if (items.some(item => item.invalid)) {
    reasons.push('An item whose name is not valid UTF-8 cannot be transferred; rename it on the host first.');
  }
  const links = items.filter(item => item.kind === 'link' || !!item.link);
  if (links.length) {
    const named = links.find(item => linkBadge(item)?.reason);
    const reason = named ? linkBadge(named)?.reason : null;
    reasons.push(reason
      ? `“${named?.name}” cannot be transferred: ${reason}`
      : 'Links and junctions are not copied; open the target folder and copy from there instead.');
  }
  if (items.some(item => item.kind === 'other')) {
    reasons.push('Special files (devices, sockets and pipes) are not copied.');
  }
  return reasons.length ? reasons.join(' ') : null;
}

/** The known total of the selected files; folders have no size until the transfer reads them. */
export function knownSelectionBytes(items: readonly FileItem[]): number {
  return items.reduce((sum, item) => sum + (item.kind === 'file' && typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0), 0);
}

export interface TransferSummaryInput {
  mode: TransferMode;
  items: readonly FileItem[];
  sourcePath: string;
  destination: { serverId: string; name: string };
  dir: string;
  conflict: TransferConflict;
  preserveMtime: boolean;
  style?: PathStyle;
}

export interface TransferSummary {
  title: string;
  what: string;
  lines: string[];
  files: number;
  folders: number;
  knownBytes: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What the confirm step says will happen, in counts and in words. No line promises a deletion before verification. */
export function transferSummary(input: TransferSummaryInput): TransferSummary {
  const files = input.items.filter(item => item.kind === 'file').length;
  const folders = input.items.filter(item => item.kind === 'dir').length;
  const knownBytes = knownSelectionBytes(input.items);
  const known = input.items.filter(item => item.kind === 'file' && typeof item.size === 'number').length;
  const what = `${plural(input.items.length, 'item')} (${plural(files, 'file')}, ${plural(folders, 'folder')})`;
  const size = known === 0
    ? 'The size is not known until the transfer reads the folders.'
    : known === files
      ? `Total size ${formatBytes(knownBytes)}.`
      : `Known file size ${formatBytes(knownBytes)}; folders are measured during the transfer.`;
  const conflict = input.conflict === 'overwrite'
    ? 'A file that already exists at the destination is replaced by the new copy.'
    : input.conflict === 'rename'
      ? 'A file that already exists at the destination is copied under a different name.'
      : 'A file that already exists at the destination is skipped and left unchanged.';
  const lines = [
    `${input.mode === 'move' ? 'Move' : 'Copy'} ${what} from ${input.sourcePath} to “${input.destination.name}” (${input.dir}).`,
    size,
    conflict,
    FOLDER_NEVER_REPLACED_TEXT,
    input.preserveMtime
      ? 'Modified times are preserved when the destination supports it; otherwise the result lists the files that kept the copy time.'
      : 'Modified times are not preserved.',
  ];
  if (input.mode === 'move') lines.push(MOVE_SAFETY_TEXT);
  const title = input.items.length === 1
    ? `${input.mode === 'move' ? 'Move' : 'Copy'} “${input.items[0].name}” to another server?`
    : `${input.mode === 'move' ? 'Move' : 'Copy'} ${plural(input.items.length, 'item')} to another server?`;
  return { title, what, lines, files, folders, knownBytes };
}

/** Does this destination path name a folder a transfer may use? */
export function destinationPathProblem(dir: string, style: PathStyle = 'posix'): string | null {
  const value = String(dir ?? '').trim();
  if (style === WINDOWS_STYLE && isDrivesPath(value)) return 'Choose a drive and a folder, not the drive list.';
  if (!value) return 'Choose a destination folder.';
  return pathProblem(value, style);
}

/** The initial folder the picker shows for a destination: its jail when it has one, else the drives view (Windows) or root. */
export function initialDestinationDir(style: PathStyle, jail?: string): string {
  const start = String(jail ?? '').trim();
  if (style !== WINDOWS_STYLE) return start.startsWith('/') ? start : '/';
  // `/` is the File Manager's "all drives" jail on Windows; it is not a folder, so show the drives view instead.
  if (/^[A-Za-z]:[\\/]/.test(start) || start.startsWith('\\\\')) return start;
  return DRIVES_PATH;
}

export interface TransferProgressView {
  phase: string;
  current: string | null;
  files: string;
  bytes: string;
  percent: number | null;
  active: boolean;
}

/** The one-line progress of a job: its phase, current item, counts and a percentage when a total is known. */
export function transferProgressView(job: Pick<TransferView, 'status' | 'phase' | 'cancelRequested' | 'progress'>): TransferProgressView {
  const active = isActiveTransfer(job.status);
  const phase = job.cancelRequested && active
    ? 'Cancelling…'
    : job.status === 'queued'
      ? 'Waiting to start'
      : job.status === 'verifying' || job.phase === 'verifying'
        ? 'Verifying by content'
        : job.status === 'deleting' || job.phase === 'deleting'
          ? 'Deleting the original'
          : job.status === 'running'
            ? 'Copying'
            : job.status === 'done'
              ? 'Finished'
              : job.status === 'failed'
                ? 'Failed'
                : 'Cancelled';
  const { filesDone, filesTotal, bytesDone, bytesTotal } = job.progress;
  const percent = bytesTotal > 0
    ? Math.max(0, Math.min(100, Math.round((bytesDone / bytesTotal) * 100)))
    : filesTotal > 0
      ? Math.max(0, Math.min(100, Math.round((filesDone / filesTotal) * 100)))
      : null;
  return {
    phase,
    current: job.progress.current,
    files: `${filesDone} of ${filesTotal} files`,
    bytes: bytesTotal > 0 ? `${formatBytes(bytesDone)} of ${formatBytes(bytesTotal)}` : formatBytes(bytesDone),
    percent,
    active,
  };
}

/** A byte rate as people read it; null until a second sample is known. */
export function transferSpeed(bytesDelta: number, msDelta: number): string | null {
  if (!Number.isFinite(bytesDelta) || !Number.isFinite(msDelta) || msDelta <= 0 || bytesDelta < 0) return null;
  const perSecond = bytesDelta / (msDelta / 1000);
  if (!Number.isFinite(perSecond) || perSecond <= 0) return null;
  return `${formatBytes(Math.round(perSecond))}/s`;
}

export interface DeleteTrouble {
  /** At least one remaining item was refused for want of permission. */
  permissionDenied: boolean;
  /** Source items the delete removed. */
  deleted: number;
  /** Source items the delete could not remove and that are still there. */
  remaining: number;
  /** Source items left in place on purpose (a link, a folder that still holds something, a file that changed). */
  keptOnPurpose: number;
  /** Every remaining refusal was already tried with the admin account, so the same retry is not offered again. */
  serviceRefused: boolean;
  /** Remaining refused items the admin account has not tried yet: exactly what a retry would name. */
  retryable: string[];
  /** The plain explanation shown instead of the raw per-item text. */
  message: string;
  /** The per-item reasons, kept for the details toggle. */
  technical: Array<{ rel: string; reason: string }>;
}

const uniqueByRel = (items: ReadonlyArray<{ rel: string; reason: string }>) => {
  const seen = new Set<string>();
  return items.filter(item => (seen.has(item.rel) ? false : (seen.add(item.rel), true)));
};

/**
 * Why a verified delete left items behind, when at least one of them was a refusal by the account rather than anything
 * else.
 *
 * The panel shows this instead of the raw `permission denied` text, and keeps the per-item reasons for a details toggle.
 * The counts say what happened: the successful items stay deleted, the refused ones remain, and the items the delete keeps
 * on purpose (links, non-empty folders, files that changed) are named as such and never trigger this message. A remainder
 * the admin account already tried is reported as such, and `retryable` names what a retry would still cover.
 */
export function deleteTrouble(job: TransferView): DeleteTrouble | null {
  if (isActiveTransfer(job.status) || !job.result) return null;
  const deletedRels = new Set(job.result.deleted ?? []);
  // A delete that failed as a whole names the source itself in `failed` rather than in `deleteFailed`, and a result stored
  // before the runner reconciled retries may still name a deleted item as failed; a deleted item is not remaining.
  const deleteStage = (job.result.failed ?? [])
    .filter(item => item.stage === 'delete')
    .map(item => ({ rel: item.rel, reason: item.reason }));
  const failed = uniqueByRel([...(job.result.deleteFailed ?? []), ...deleteStage])
    .filter(item => !deletedRels.has(item.rel));
  const refused = failed.filter(item => isPermissionDeniedReason(item.reason));
  if (!refused.length) return null;
  const manual = job.result.manualDelete;
  // A result stored before `serviceFailed` existed only names the last attempt, so a service attempt counts as tried.
  const serviceFailed = new Set([
    ...(manual?.serviceFailed ?? []),
    ...(manual?.account === 'service' ? (manual.failed ?? []).map(item => item.rel) : []),
  ]);
  const retryable = refused.filter(item => !serviceFailed.has(item.rel)).map(item => item.rel);
  const serviceRefused = retryable.length === 0;
  const failedRels = new Set(failed.map(item => item.rel));
  const keptOnPurpose = uniqueByRel(job.result.deleteSkipped ?? [])
    .filter(item => !deletedRels.has(item.rel) && !failedRels.has(item.rel)).length;
  const deleted = deletedRels.size;
  const remaining = failed.length;
  const intro = serviceRefused
    ? 'The files were copied and checked, and the original was kept. The account this widget uses does not have permission to remove these items, and the admin account could not delete these either.'
    : refused.length < failed.length
      ? 'The files were copied and checked, and the original was kept. Bosun could not delete some of these items because the account this widget uses does not have permission to remove them (they may belong to another account, such as the administrator); the others failed for another reason.'
      : 'The files were copied and checked, and the original was kept. Bosun could not delete it because the account this widget uses does not have permission to remove these items (they may belong to another account, such as the administrator).';
  const parts = [
    intro,
    `${plural(deleted, 'source item')} deleted; ${plural(remaining, 'item')} still there.`,
    // The all scope was acknowledged as deleting unverified items, so it must not claim otherwise.
    job.result.manualDelete?.scope === 'all'
      ? 'Only the items this transfer listed were named, one at a time; no folder was removed recursively.'
      : 'Only files whose copy was verified were touched; nothing unverified was deleted.',
  ];
  if (keptOnPurpose > 0) {
    parts.push(`${plural(keptOnPurpose, 'item')} were also left in place on purpose (a link, a folder that still holds something, or a file that changed since the copy).`);
  }
  return { permissionDenied: true, deleted, remaining, keptOnPurpose, serviceRefused, retryable, message: parts.join(' '), technical: failed };
}

export interface TransferResultCard {
  tone: 'success' | 'warning' | 'error';
  title: string;
  summary: string[];
  skipped: TransferIssue[];
  failed: TransferIssue[];
  warnings: string[];
  /** "A partial copy was left at <path> on <server>; it is safe to delete", one per folder the job left behind. */
  leftovers: string[];
  deleted: string[];
  deleteSkipped: Array<{ rel: string; reason: string }>;
  deleteFailed: Array<{ rel: string; reason: string }>;
  /** The friendly explanation of a permission refusal, with the technical reasons kept for a details toggle. */
  deleteTrouble: DeleteTrouble | null;
  /** Exactly "The original was kept." for a move that did not remove every source item. */
  keptStatement: string | null;
  deleteSource: DeleteSourcePlan | null;
}

const relName = (rel: string) => (rel === '' ? 'the source itself' : rel);

/**
 * How a finished job reads: counts, what was skipped or failed and why, what happened to a move's source, and which
 * folders it left at the destination. `nameOf` names the server a leftover is on; without it the server id is shown.
 */
export function transferResultCard(job: TransferView, nameOf?: (serverId: string) => string | null | undefined): TransferResultCard | null {
  if (isActiveTransfer(job.status) || !job.result) return null;
  const result = job.result;
  const move = job.mode === 'move';
  const summary: string[] = [];
  summary.push(`${plural(result.copied, 'file')} of ${plural(result.filesTotal, 'file')} copied${result.verified ? ' and verified by content' : ''}.`);
  if (!result.verified && result.verifiedRels.length) {
    const stopped = job.status === 'cancelled' ? 'before the cancellation' : job.status === 'failed' ? 'before the failure' : 'before the transfer stopped';
    summary.push(`${plural(result.verifiedRels.length, 'file')} verified by content ${stopped}.`);
  }
  if (result.bytesCopied > 0) summary.push(`${formatBytes(result.bytesCopied)} copied.`);
  if (move) {
    summary.push(`${plural(result.moved, 'file')} deleted from the source after verification; ${plural(result.deleted.length, 'source item')} removed in total.`);
    if (!result.sourceKept) summary.push('The original was removed.');
  }
  if (job.status === 'cancelled') summary.push('The transfer was cancelled before it finished; the source was not changed by the cancellation.');
  if (job.status === 'failed' && !result.verified) summary.push('The copy did not pass verification, so the original stays.');

  // A stored leftover sentence is rebuilt here so it can name the server; drop the stored copy to avoid saying it twice.
  const leftovers = (result.leftovers ?? []).map(leftover => leftoverText(leftover, nameOf?.(leftover.serverId)));
  const warnings = result.warnings.filter(warning => !warning.startsWith(LEFTOVER_TEXT_PREFIX));
  if (result.mtimeNotPreservedCount > 0) {
    const names = result.mtimeNotPreserved.slice(0, 5).map(relName).join(', ');
    warnings.push(`The modified time could not be preserved for ${plural(result.mtimeNotPreservedCount, 'file')}${names ? `: ${names}${result.mtimeNotPreservedCount > 5 ? ', and more' : ''}` : ''}.`);
  }

  const title = job.status === 'failed'
    ? 'Transfer failed'
    : job.status === 'cancelled'
      ? 'Transfer cancelled'
      : move
        ? result.sourceKept ? 'Move finished; the original was kept' : 'Move finished'
        : result.verified ? 'Copy finished and verified' : 'Copy finished';
  const tone: TransferResultCard['tone'] = job.status === 'failed'
    ? 'error'
    : job.status === 'cancelled' || result.skipped.length || result.failed.length || warnings.length || (move && result.sourceKept)
      ? 'warning'
      : 'success';
  return {
    tone,
    title,
    summary,
    skipped: result.skipped,
    failed: result.failed,
    warnings,
    leftovers,
    deleted: result.deleted,
    deleteSkipped: result.deleteSkipped,
    deleteFailed: result.deleteFailed,
    deleteTrouble: deleteTrouble(job),
    keptStatement: move && result.sourceKept ? 'The original was kept.' : null,
    deleteSource: deleteSourcePlan(job),
  };
}

export interface DeleteSourcePlan {
  scope: 'verified' | 'all';
  /** 'unverified' for the `all` scope, which the API refuses without it. */
  acknowledge: 'unverified' | null;
  title: string;
  intro: string;
  /** The exact source items the request will name. */
  items: string[];
  more: number;
  warning: string;
  confirmLabel: string;
}

/**
 * When the explicit "Delete the source myself…" action may be offered and what its confirmation says.
 *
 * A verified job deletes only the files whose three hashes agreed. A job that failed verification may delete every
 * remaining item, but only with `acknowledge: 'unverified'` and a warning that says so. A running job never offers it.
 */
export function deleteSourcePlan(job: TransferView): DeleteSourcePlan | null {
  if (isActiveTransfer(job.status) || !job.result || !job.deleteSourceAvailable) return null;
  const result = job.result;
  const deleted = new Set(result.deleted ?? []);
  const remaining = (result.verifiedRels ?? []).filter(rel => !deleted.has(rel));
  if (result.verified) {
    if (!remaining.length) return null;
    return {
      scope: 'verified',
      acknowledge: null,
      title: `Delete ${plural(remaining.length, 'verified source file')}?`,
      intro: `This deletes ${plural(remaining.length, 'verified source file')} from ${result.sourceRoot}. Each file is read once more and deleted only when its size, modified time and SHA-256 still match the verified copy. Folders that are empty afterwards are removed; a folder that still holds anything stays.`,
      items: remaining,
      more: 0,
      warning: 'Deletion cannot be undone; Bosun has no trash.',
      confirmLabel: `Delete ${plural(remaining.length, 'verified file')}`,
    };
  }
  if (job.status !== 'failed') {
    // A cancelled transfer may still have verified files; the API refuses the "all" scope for it.
    if (!remaining.length) return null;
    return {
      scope: 'verified',
      acknowledge: null,
      title: `Delete ${plural(remaining.length, 'verified source file')}?`,
      intro: `This deletes only the ${plural(remaining.length, 'file')} whose copy was verified from ${result.sourceRoot}. Each file is read once more before it is deleted. Everything else in the source stays.`,
      items: remaining,
      more: 0,
      warning: 'Deletion cannot be undone; Bosun has no trash.',
      confirmLabel: `Delete ${plural(remaining.length, 'verified file')}`,
    };
  }
  const known = Array.from(new Set([
    ...(result.verifiedRels ?? []),
    ...result.skipped.map(issue => issue.rel),
    ...result.failed.map(issue => issue.rel),
  ])).filter(rel => !deleted.has(rel));
  if (!known.length) return null;
  const remainingFiles = Math.max(0, result.filesTotal - deleted.size);
  return {
    scope: 'all',
    acknowledge: 'unverified',
    title: `Delete the source of a copy that failed verification?`,
    intro: `This deletes the source folder ${result.sourceRoot} item by item: every one of the ${plural(remainingFiles, 'file')} the transfer listed that is still there, including files whose content was never verified. The files are deleted one at a time, never recursively.`,
    items: known,
    more: Math.max(0, remainingFiles - known.length),
    warning: 'Warning: some of these files were never verified. Deleting them can lose data that is not on the destination. Only continue if you have checked the destination yourself.',
    confirmLabel: 'Delete unverified source items',
  };
}

export const ADMIN_RETRY_TITLE = 'This needs the admin account. Retry with it?';
export const ADMIN_RETRY_INTRO =
  'The File Manager can run the same verified delete through its admin service account. Only the files whose copy was verified are named, each one is read once more, and a folder is removed only when it is empty.';
export const ADMIN_RETRY_LABEL = 'Retry as admin';

export interface DeleteSourceRetry {
  plan: DeleteSourcePlan;
  title: string;
  intro: string;
  confirmLabel: string;
}

/**
 * The explicit admin retry, offered only after a permission refusal and only to a caller who may use the service
 * account on the SOURCE server. It reuses the verified plan (never the `all` scope), so nothing unverified is named.
 * `canUseServiceAccount` only decides whether to show the prompt; the API checks the admin permission again.
 */
export function deleteSourceRetry(job: TransferView, canUseServiceAccount: boolean): DeleteSourceRetry | null {
  if (!canUseServiceAccount) return null;
  const trouble = deleteTrouble(job);
  // The admin account was refused for everything that remains: the same retry is not offered again.
  if (!trouble || trouble.serviceRefused) return null;
  const plan = deleteSourcePlan(job);
  if (!plan || plan.scope !== 'verified') return null;
  // Name the refused items the admin account has not tried; the request itself re-derives the same verified set.
  const wanted = new Set(trouble.retryable);
  const items = plan.items.filter(rel => wanted.has(rel));
  return {
    plan: { ...plan, items: items.length ? items : plan.items },
    title: ADMIN_RETRY_TITLE,
    intro: ADMIN_RETRY_INTRO,
    confirmLabel: ADMIN_RETRY_LABEL,
  };
}

/** The request body of `POST /api/transfers/:id/delete-source` for a plan. */
export function deleteSourceBody(
  plan: DeleteSourcePlan,
  account: DeleteSourceAccount = 'widget',
): { confirm: true; scope: 'verified' | 'all'; acknowledge?: 'unverified'; account?: 'service' } {
  return {
    confirm: true,
    scope: plan.scope,
    ...(plan.acknowledge ? { acknowledge: plan.acknowledge } : {}),
    ...(account === 'service' ? { account: 'service' as const } : {}),
  };
}

/** What `POST /api/transfers/:id/delete-source` answers. */
export interface DeleteSourceResult {
  deleted: string[];
  skipped: Array<{ rel: string; reason: string }>;
  failed: Array<{ rel: string; reason: string }>;
  sourceKept: boolean;
}

/** What the API answered after a manual delete, in words. */
export function deleteSourceOutcome(result: DeleteSourceResult): string {
  const parts = [`Deleted ${plural(result.deleted.length, 'source item')}.`];
  if (result.skipped.length) parts.push(`${plural(result.skipped.length, 'item')} skipped: ${result.skipped.map(s => `${relName(s.rel)} (${s.reason})`).join(', ')}.`);
  if (result.failed.length) parts.push(`${plural(result.failed.length, 'item')} could not be deleted: ${result.failed.map(f => `${relName(f.rel)} (${f.reason})`).join(', ')}.`);
  parts.push(result.sourceKept ? 'The original was kept.' : 'The original was removed.');
  return parts.join(' ');
}

/** The API's own message, verbatim; a bare status only when the body carried none. */
export function apiErrorMessage(status: number, body: unknown): string {
  const error = (body as { error?: unknown } | null)?.error;
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string' && (error as { message: string }).message.trim()) {
    return (error as { message: string }).message;
  }
  return `The request failed (HTTP ${status}).`;
}
