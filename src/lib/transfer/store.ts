/**
 * The database side of a transfer. A transfer outlives the HTTP request that started it, so its record lives in
 * `transfers`; every node can show it and a node that restarts can mark what it was running as interrupted.
 *
 * The store takes a tiny `TransferDb` instead of importing rqlite directly, so the recovery rules can be tested with an
 * in-memory database and the production code still uses the shared rqlite client.
 */
import crypto from 'crypto';
import os from 'os';
import { rqlite } from '@/lib/db/rqlite-client';
import { leftoverText } from './types';
import type {
  TransferConflict, TransferJobRecord, TransferManifest, TransferMode, TransferProgress, TransferResult, TransferStatus,
} from './types';

export interface TransferDb {
  query(sql: string, params?: unknown[]): Promise<{ columns: string[]; values: unknown[][] }>;
  execute(sql: string, params?: unknown[]): Promise<{ rows_affected: number }>;
}

export const ACTIVE_TRANSFER_STATUSES: TransferStatus[] = ['queued', 'running', 'verifying', 'deleting'];
const ACTIVE_SQL = `('queued', 'running', 'verifying', 'deleting')`;

/** A running transfer nobody has updated for this long is `failed: interrupted`. */
export const TRANSFER_STALE_MS = 10 * 60 * 1000;

export const nodeName = (): string => process.env.BOSUN_NODE_ID || os.hostname();

function rows(result: { columns: string[]; values: unknown[][] }): Record<string, unknown>[] {
  return (result.values ?? []).map(row => Object.fromEntries(result.columns.map((column, index) => [column, row[index]])));
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try { return (JSON.parse(String(raw)) ?? fallback) as T; } catch { return fallback; }
}

function toRecord(row: Record<string, unknown>): TransferJobRecord {
  return {
    id: String(row.id),
    ownerUserId: row.owner_user_id ? String(row.owner_user_id) : null,
    from: {
      serverId: String(row.from_server_id),
      path: String(row.from_path),
      ...(row.from_jail ? { jail: String(row.from_jail) } : {}),
    },
    to: {
      serverId: String(row.to_server_id),
      dir: String(row.to_dir),
      ...(row.to_jail ? { jail: String(row.to_jail) } : {}),
    },
    mode: String(row.mode) as TransferMode,
    conflict: String(row.conflict) as TransferConflict,
    preserveMtime: Number(row.preserve_mtime) === 1,
    status: String(row.status) as TransferStatus,
    phase: row.phase ? String(row.phase) : null,
    node: row.node ? String(row.node) : null,
    filesTotal: Number(row.files_total ?? 0),
    filesDone: Number(row.files_done ?? 0),
    bytesTotal: Number(row.bytes_total ?? 0),
    bytesDone: Number(row.bytes_done ?? 0),
    currentItem: row.current_item ? String(row.current_item) : null,
    message: row.message ? String(row.message) : null,
    result: parseJson<TransferResult | null>(row.result, null),
    manifest: parseJson<TransferManifest | null>(row.manifest, null),
    cancelRequested: Number(row.cancel_requested) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt: row.finished_at ? Number(row.finished_at) : null,
  };
}

export interface CreateTransferInput {
  ownerUserId: string | null;
  from: { serverId: string; path: string; jail?: string };
  to: { serverId: string; dir: string; jail?: string };
  mode: TransferMode;
  conflict: TransferConflict;
  preserveMtime: boolean;
}

export interface TransferStore {
  create(input: CreateTransferInput, now?: number): Promise<TransferJobRecord>;
  get(id: string): Promise<TransferJobRecord | null>;
  list(opts?: { ownerUserId?: string | null; limit?: number; status?: TransferStatus | null }, now?: number): Promise<TransferJobRecord[]>;
  activeCount(serverId: string): Promise<number>;
  markRunning(id: string, now?: number): Promise<boolean>;
  setPhase(id: string, phase: 'running' | 'verifying' | 'deleting', now?: number): Promise<void>;
  progress(id: string, progress: TransferProgress, now?: number): Promise<{ cancelRequested: boolean; stillRunning: boolean }>;
  finish(id: string, status: Exclude<TransferStatus, 'queued' | 'running' | 'verifying' | 'deleting'>, result: TransferResult, message: string, now?: number): Promise<boolean>;
  requestCancel(id: string): Promise<boolean>;
  setManifest(id: string, manifest: TransferManifest): Promise<void>;
  setResult(id: string, result: TransferResult): Promise<void>;
  /** Rewrite the final state of a finished job after a manual source delete: status, result and message together. */
  setOutcome(id: string, status: 'done' | 'failed' | 'cancelled', result: TransferResult, message: string, now?: number): Promise<boolean>;
  recoverInterrupted(node?: string, now?: number): Promise<number>;
  expireStale(now?: number, staleMs?: number): Promise<number>;
}

export function createTransferStore(db: TransferDb = rqlite): TransferStore {
  return {
    async create(input, now = Date.now()) {
      const id = crypto.randomUUID();
      await db.execute(
        `INSERT INTO transfers (id, owner_user_id, from_server_id, from_path, from_jail, to_server_id, to_dir, to_jail, mode, conflict,
           preserve_mtime, status, phase, node, files_total, files_done, bytes_total, bytes_done, current_item, message, result, manifest,
           cancel_requested, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', ?, 0, 0, 0, 0, NULL, NULL, NULL, NULL, 0, ?, ?, NULL)`,
        [id, input.ownerUserId, input.from.serverId, input.from.path, input.from.jail ?? null,
          input.to.serverId, input.to.dir, input.to.jail ?? null, input.mode, input.conflict,
          input.preserveMtime ? 1 : 0, nodeName(), now, now]);
      return {
        id,
        ownerUserId: input.ownerUserId,
        from: input.from,
        to: input.to,
        mode: input.mode,
        conflict: input.conflict,
        preserveMtime: input.preserveMtime,
        status: 'queued',
        phase: 'queued',
        node: nodeName(),
        filesTotal: 0,
        filesDone: 0,
        bytesTotal: 0,
        bytesDone: 0,
        currentItem: null,
        message: null,
        result: null,
        manifest: null,
        cancelRequested: false,
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
      };
    },

    async get(id) {
      const result = await db.query('SELECT * FROM transfers WHERE id = ?', [id]);
      const row = rows(result)[0];
      return row ? toRecord(row) : null;
    },

    async list(opts = {}, now = Date.now()) {
      await this.expireStale(now);
      const where: string[] = [];
      const params: unknown[] = [];
      if (opts.ownerUserId) { where.push('owner_user_id = ?'); params.push(opts.ownerUserId); }
      if (opts.status) { where.push('status = ?'); params.push(opts.status); }
      const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
      params.push(limit);
      const sql = `SELECT * FROM transfers${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
      return rows(await db.query(sql, params)).map(toRecord);
    },

    async activeCount(serverId) {
      const result = await db.query(
        `SELECT COUNT(*) FROM transfers WHERE status IN ${ACTIVE_SQL} AND (from_server_id = ? OR to_server_id = ?)`,
        [serverId, serverId]);
      return Number(result.values?.[0]?.[0] ?? 0);
    },

    async markRunning(id, now = Date.now()) {
      const result = await db.execute(
        `UPDATE transfers SET status = 'running', phase = 'running', node = ?, updated_at = ? WHERE id = ? AND status = 'queued'`,
        [nodeName(), now, id]);
      return result.rows_affected > 0;
    },

    async setPhase(id, phase, now = Date.now()) {
      await db.execute(`UPDATE transfers SET status = ?, phase = ?, updated_at = ? WHERE id = ? AND status IN ${ACTIVE_SQL}`, [phase, phase, now, id]);
    },

    async progress(id, progress, now = Date.now()) {
      await db.execute(
        `UPDATE transfers SET files_done = ?, files_total = ?, bytes_done = ?, bytes_total = ?, current_item = ?, updated_at = ?
         WHERE id = ? AND status IN ${ACTIVE_SQL}`,
        [progress.filesDone, progress.filesTotal, progress.bytesDone, progress.bytesTotal, progress.current, now, id]);
      const result = await db.query('SELECT status, cancel_requested FROM transfers WHERE id = ?', [id]);
      const row = result.values?.[0];
      return { cancelRequested: !!row && Number(row[1]) === 1, stillRunning: !!row && ACTIVE_TRANSFER_STATUSES.includes(String(row[0]) as TransferStatus) };
    },

    async finish(id, status, result, message, now = Date.now()) {
      const updated = await db.execute(
        `UPDATE transfers SET status = ?, phase = ?, result = ?, message = ?, finished_at = ?, updated_at = ?
         WHERE id = ? AND status IN ${ACTIVE_SQL}`,
        [status, status, JSON.stringify(result), message.slice(0, 1000), now, now, id]);
      return updated.rows_affected > 0;
    },

    async requestCancel(id) {
      const result = await db.execute(`UPDATE transfers SET cancel_requested = 1, updated_at = ? WHERE id = ? AND status IN ${ACTIVE_SQL}`, [Date.now(), id]);
      return result.rows_affected > 0;
    },

    async setManifest(id, manifest) {
      await db.execute('UPDATE transfers SET manifest = ?, updated_at = ? WHERE id = ?', [JSON.stringify(manifest), Date.now(), id]);
    },

    async setResult(id, result) {
      await db.execute('UPDATE transfers SET result = ?, updated_at = ? WHERE id = ?', [JSON.stringify(result), Date.now(), id]);
    },

    async setOutcome(id, status, result, message, now = Date.now()) {
      const updated = await db.execute(
        `UPDATE transfers SET status = ?, phase = ?, result = ?, message = ?, updated_at = ?
         WHERE id = ? AND status IN ('done', 'failed', 'cancelled')`,
        [status, status, JSON.stringify(result), message.slice(0, 1000), now, id]);
      return updated.rows_affected > 0;
    },

    async recoverInterrupted(node = nodeName(), now = Date.now()) {
      const result = await db.query(`SELECT * FROM transfers WHERE node = ? AND status IN ${ACTIVE_SQL}`, [node]);
      const active = rows(result).map(toRecord);
      for (const row of active) {
        const interrupted = interruptedResult(row, 'Bosun restarted before the transfer finished');
        await db.execute(
          `UPDATE transfers SET status = 'failed', phase = 'failed', message = ?, result = ?, finished_at = ?, updated_at = ?
           WHERE id = ? AND status IN ${ACTIVE_SQL}`,
          [interrupted.reason, JSON.stringify(interrupted), now, now, row.id]);
      }
      return active.length;
    },

    async expireStale(now = Date.now(), staleMs = TRANSFER_STALE_MS) {
      const result = await db.query(`SELECT * FROM transfers WHERE status IN ${ACTIVE_SQL} AND updated_at < ?`, [now - staleMs]);
      const active = rows(result).map(toRecord);
      for (const row of active) {
        const interrupted = interruptedResult(row, 'Bosun lost contact with the node running the transfer');
        await db.execute(
          `UPDATE transfers SET status = 'failed', phase = 'failed', message = ?, result = ?, finished_at = ?, updated_at = ?
           WHERE id = ? AND status IN ${ACTIVE_SQL}`,
          [interrupted.reason, JSON.stringify(interrupted), now, now, row.id]);
      }
      return active.length;
    },
  };
}

function interruptedResult(row: TransferJobRecord, why: string): TransferResult {
  const reason = `Interrupted: ${why}; the source was not changed`;
  // The staging folder was stored the moment the engine created it, so a restart can still name the partial copy.
  const leftovers = row.result?.leftovers ?? [];
  return {
    verified: false,
    copied: 0,
    moved: 0,
    deleted: [],
    verifiedRels: [],
    verifiedHashes: {},
    skipped: [],
    failed: [{ rel: '', reason, stage: 'copy' }],
    sourceKept: true,
    sourceRoot: row.from.path,
    destinationRoot: null,
    bytesCopied: 0,
    filesTotal: row.filesTotal,
    bytesTotal: row.bytesTotal,
    mtimeNotPreserved: [],
    mtimeNotPreservedCount: 0,
    deleteSkipped: [],
    deleteFailed: [],
    warnings: [why, ...leftovers.map(leftover => leftoverText(leftover))],
    leftovers,
    reason,
  };
}

/** The public view of a transfer: no manifest (it can be large), no node. */
export interface TransferView {
  id: string;
  ownerUserId: string | null;
  from: TransferJobRecord['from'];
  to: TransferJobRecord['to'];
  mode: TransferMode;
  conflict: TransferConflict;
  preserveMtime: boolean;
  status: TransferStatus;
  phase: string | null;
  progress: TransferProgress;
  message: string | null;
  /** The stored hashes are for the manual delete only; the polled view omits them. */
  result: Omit<TransferResult, 'verifiedHashes'> | null;
  cancelRequested: boolean;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  deleteSourceAvailable: boolean;
}

export function transferView(record: TransferJobRecord): TransferView {
  const result = record.result;
  let publicResult: Omit<TransferResult, 'verifiedHashes'> | null = null;
  if (result) {
    const { verifiedHashes, ...rest } = result;
    void verifiedHashes;
    publicResult = rest;
  }
  return {
    id: record.id,
    ownerUserId: record.ownerUserId,
    from: record.from,
    to: record.to,
    mode: record.mode,
    conflict: record.conflict,
    preserveMtime: record.preserveMtime,
    status: record.status,
    phase: record.phase,
    progress: {
      filesDone: record.filesDone,
      filesTotal: record.filesTotal,
      bytesDone: record.bytesDone,
      bytesTotal: record.bytesTotal,
      current: record.currentItem,
    },
    message: record.message,
    result: publicResult,
    cancelRequested: record.cancelRequested,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    finishedAt: record.finishedAt,
    deleteSourceAvailable: !!result && !!record.manifest && (record.status === 'done' || record.status === 'failed' || record.status === 'cancelled') && (result.verified || result.copied > 0 || result.failed.length > 0),
  };
}

/** The production store. */
export const transferStore = createTransferStore();
