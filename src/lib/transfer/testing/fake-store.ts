/** An in-memory TransferStore for runner and route tests. */
import { ACTIVE_TRANSFER_STATUSES, nodeName, type CreateTransferInput, type TransferStore } from '../store';
import type { TransferJobRecord, TransferManifest, TransferProgress, TransferResult, TransferStatus } from '../types';

let sequence = 0;

export function transferRecord(overrides: Partial<TransferJobRecord> = {}): TransferJobRecord {
  const now = 1000;
  sequence += 1;
  return {
    id: `transfer-${sequence}`,
    ownerUserId: 'user-1',
    from: { serverId: 'source', path: '/data' },
    to: { serverId: 'destination', dir: '/dest' },
    mode: 'copy',
    conflict: 'skip',
    preserveMtime: true,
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
    ...overrides,
  };
}

export class MemoryTransferStore implements TransferStore {
  records = new Map<string, TransferJobRecord>();

  add(record: TransferJobRecord): TransferJobRecord {
    this.records.set(record.id, record);
    return record;
  }

  async create(input: CreateTransferInput, now = 1000): Promise<TransferJobRecord> {
    return this.add(transferRecord({
      ownerUserId: input.ownerUserId,
      from: input.from,
      to: input.to,
      mode: input.mode,
      conflict: input.conflict,
      preserveMtime: input.preserveMtime,
      createdAt: now,
      updatedAt: now,
    }));
  }

  async get(id: string): Promise<TransferJobRecord | null> {
    return this.records.get(id) ?? null;
  }

  async list(opts: { ownerUserId?: string | null; limit?: number; status?: TransferStatus | null } = {}): Promise<TransferJobRecord[]> {
    let rows = Array.from(this.records.values());
    if (opts.ownerUserId) rows = rows.filter(row => row.ownerUserId === opts.ownerUserId);
    if (opts.status) rows = rows.filter(row => row.status === opts.status);
    return rows.sort((a, b) => b.createdAt - a.createdAt).slice(0, opts.limit ?? 50);
  }

  async activeCount(serverId: string): Promise<number> {
    return Array.from(this.records.values()).filter(row => ACTIVE_TRANSFER_STATUSES.includes(row.status)
      && (row.from.serverId === serverId || row.to.serverId === serverId)).length;
  }

  async markRunning(id: string, now = 1000): Promise<boolean> {
    const row = this.records.get(id);
    if (!row || row.status !== 'queued') return false;
    Object.assign(row, { status: 'running', phase: 'running', node: nodeName(), updatedAt: now });
    return true;
  }

  async setPhase(id: string, phase: 'running' | 'verifying' | 'deleting', now = 1000): Promise<void> {
    const row = this.records.get(id);
    if (row && ACTIVE_TRANSFER_STATUSES.includes(row.status)) Object.assign(row, { status: phase, phase, updatedAt: now });
  }

  async progress(id: string, progress: TransferProgress, now = 1000): Promise<{ cancelRequested: boolean; stillRunning: boolean }> {
    const row = this.records.get(id);
    if (!row) return { cancelRequested: false, stillRunning: false };
    if (ACTIVE_TRANSFER_STATUSES.includes(row.status)) {
      Object.assign(row, {
        filesDone: progress.filesDone, filesTotal: progress.filesTotal,
        bytesDone: progress.bytesDone, bytesTotal: progress.bytesTotal,
        currentItem: progress.current, updatedAt: now,
      });
    }
    return { cancelRequested: row.cancelRequested, stillRunning: ACTIVE_TRANSFER_STATUSES.includes(row.status) };
  }

  async finish(id: string, status: 'done' | 'failed' | 'cancelled', result: TransferResult, message: string, now = 1000): Promise<boolean> {
    const row = this.records.get(id);
    if (!row || !ACTIVE_TRANSFER_STATUSES.includes(row.status)) return false;
    Object.assign(row, { status, phase: status, result, message, finishedAt: now, updatedAt: now });
    return true;
  }

  async requestCancel(id: string): Promise<boolean> {
    const row = this.records.get(id);
    if (!row || !ACTIVE_TRANSFER_STATUSES.includes(row.status)) return false;
    row.cancelRequested = true;
    return true;
  }

  async setManifest(id: string, manifest: TransferManifest): Promise<void> {
    const row = this.records.get(id);
    if (row) row.manifest = manifest;
  }

  async setResult(id: string, result: TransferResult): Promise<void> {
    const row = this.records.get(id);
    if (row) row.result = result;
  }

  async setOutcome(id: string, status: 'done' | 'failed' | 'cancelled', result: TransferResult, message: string, now = 1000): Promise<boolean> {
    const row = this.records.get(id);
    if (!row || !['done', 'failed', 'cancelled'].includes(row.status)) return false;
    Object.assign(row, { status, phase: status, result, message, updatedAt: now });
    return true;
  }

  async recoverInterrupted(node = nodeName(), now = 1000): Promise<number> {
    let count = 0;
    for (const row of Array.from(this.records.values())) {
      if (row.node !== node || !ACTIVE_TRANSFER_STATUSES.includes(row.status)) continue;
      row.status = 'failed';
      row.phase = 'failed';
      row.message = 'Interrupted';
      row.finishedAt = now;
      count += 1;
    }
    return count;
  }

  async expireStale(): Promise<number> {
    return 0;
  }
}
