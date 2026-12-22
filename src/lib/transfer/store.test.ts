import { afterEach, describe, expect, it } from 'vitest';
import { createTransferStore, type TransferDb } from './store';

/** A tiny in-memory stand-in for the handful of statements the transfer store sends. */
class FakeDb implements TransferDb {
  rows: Array<Record<string, unknown>> = [];
  private columns = ['id', 'owner_user_id', 'from_server_id', 'from_path', 'from_jail', 'to_server_id', 'to_dir', 'to_jail', 'mode', 'conflict',
    'preserve_mtime', 'status', 'phase', 'node', 'files_total', 'files_done', 'bytes_total', 'bytes_done', 'current_item', 'message', 'result',
    'manifest', 'cancel_requested', 'created_at', 'updated_at', 'finished_at'];

  async query(sql: string, params: unknown[] = []) {
    let rows = this.rows;
    if (sql.includes('WHERE id = ?')) rows = rows.filter(row => row.id === params[0]);
    else if (sql.includes('COUNT(*)')) {
      const server = params[0];
      return { columns: ['count'], values: [[rows.filter(row => ['queued', 'running', 'verifying', 'deleting'].includes(String(row.status))
        && (row.from_server_id === server || row.to_server_id === server)).length]] };
    } else if (sql.includes('WHERE node = ?')) {
      rows = rows.filter(row => row.node === params[0] && ['queued', 'running', 'verifying', 'deleting'].includes(String(row.status)));
    } else if (sql.includes('updated_at < ?')) {
      rows = rows.filter(row => Number(row.updated_at) < Number(params[0]) && ['queued', 'running', 'verifying', 'deleting'].includes(String(row.status)));
    } else if (sql.includes('ORDER BY created_at DESC LIMIT ?')) {
      rows = [...rows].sort((a, b) => Number(b.created_at) - Number(a.created_at)).slice(0, Number(params[params.length - 1]));
    }
    if (sql.startsWith('SELECT status, cancel_requested')) {
      return { columns: ['status', 'cancel_requested'], values: rows.map(row => [row.status, row.cancel_requested]) };
    }
    return { columns: this.columns, values: rows.map(row => this.columns.map(column => row[column])) };
  }

  async execute(sql: string, params: unknown[] = []) {
    const byId = (id: unknown) => this.rows.find(row => row.id === id);
    if (sql.startsWith('INSERT INTO transfers')) {
      const [id, owner, fromServer, fromPath, fromJail, toServer, toDir, toJail, mode, conflict, preserve, node, created, updated] = params;
      this.rows.push({
        id, owner_user_id: owner, from_server_id: fromServer, from_path: fromPath, from_jail: fromJail,
        to_server_id: toServer, to_dir: toDir, to_jail: toJail, mode, conflict, preserve_mtime: preserve,
        status: 'queued', phase: 'queued', node, files_total: 0, files_done: 0, bytes_total: 0, bytes_done: 0,
        current_item: null, message: null, result: null, manifest: null, cancel_requested: 0, created_at: created, updated_at: updated, finished_at: null,
      });
      return { rows_affected: 1 };
    }
    if (sql.includes("status = 'failed'")) {
      const [message, result, finished, updated, id] = params;
      const row = byId(id);
      if (!row || !['queued', 'running', 'verifying', 'deleting'].includes(String(row.status))) return { rows_affected: 0 };
      Object.assign(row, { status: 'failed', phase: 'failed', message, result, finished_at: finished, updated_at: updated });
      return { rows_affected: 1 };
    }
    if (sql.includes("status = 'running'")) {
      const [node, updated, id] = params;
      const row = byId(id);
      if (!row || row.status !== 'queued') return { rows_affected: 0 };
      Object.assign(row, { status: 'running', phase: 'running', node, updated_at: updated });
      return { rows_affected: 1 };
    }
    if (sql.includes("status IN ('done', 'failed', 'cancelled')")) {
      const [status, phase, result, message, updated, id] = params;
      const row = byId(id);
      if (!row || !['done', 'failed', 'cancelled'].includes(String(row.status))) return { rows_affected: 0 };
      Object.assign(row, { status, phase, result, message, updated_at: updated });
      return { rows_affected: 1 };
    }
    if (sql.includes('result = ?, message = ?')) {
      const [status, phase, result, message, finished, updated, id] = params;
      const row = byId(id);
      if (!row || !['queued', 'running', 'verifying', 'deleting'].includes(String(row.status))) return { rows_affected: 0 };
      Object.assign(row, { status, phase, result, message, finished_at: finished, updated_at: updated });
      return { rows_affected: 1 };
    }
    if (sql.includes('files_done = ?')) {
      const [filesDone, filesTotal, bytesDone, bytesTotal, current, updated, id] = params;
      const row = byId(id);
      if (row) Object.assign(row, { files_done: filesDone, files_total: filesTotal, bytes_done: bytesDone, bytes_total: bytesTotal, current_item: current, updated_at: updated });
      return { rows_affected: row ? 1 : 0 };
    }
    if (sql.includes('status = ?, phase = ?, updated_at = ?')) {
      const [status, phase, updated, id] = params;
      const row = byId(id);
      if (row) Object.assign(row, { status, phase, updated_at: updated });
      return { rows_affected: row ? 1 : 0 };
    }
    if (sql.includes('cancel_requested = 1')) {
      const [updated, id] = params;
      const row = byId(id);
      if (row) Object.assign(row, { cancel_requested: 1, updated_at: updated });
      return { rows_affected: row ? 1 : 0 };
    }
    if (sql.includes('manifest = ?')) {
      const [manifest, updated, id] = params;
      const row = byId(id);
      if (row) Object.assign(row, { manifest, updated_at: updated });
      return { rows_affected: row ? 1 : 0 };
    }
    if (sql.includes('SET result = ?')) {
      const [result, updated, id] = params;
      const row = byId(id);
      if (row) Object.assign(row, { result, updated_at: updated });
      return { rows_affected: row ? 1 : 0 };
    }
    throw new Error(`unhandled SQL: ${sql}`);
  }
}

/** A result with nothing in it, for the tests that only care about one field. */
function interruptedShape(record: Awaited<ReturnType<ReturnType<typeof createTransferStore>['get']>>) {
  return {
    verified: false, copied: 0, moved: 0, deleted: [] as string[], verifiedRels: [] as string[], verifiedHashes: {} as Record<string, string>,
    skipped: [], failed: [], sourceKept: true, sourceRoot: record?.from.path ?? '/data', destinationRoot: null,
    bytesCopied: 0, filesTotal: 0, bytesTotal: 0, mtimeNotPreserved: [], mtimeNotPreservedCount: 0,
    deleteSkipped: [], deleteFailed: [], warnings: [] as string[], reason: '',
  };
}

const input = {
  ownerUserId: 'user-1',
  from: { serverId: 's1', path: '/data' },
  to: { serverId: 's2', dir: '/dest' },
  mode: 'copy' as const,
  conflict: 'skip' as const,
  preserveMtime: true,
};

afterEach(() => { delete process.env.BOSUN_NODE_ID; });

describe('the transfer store', () => {
  it('marks this node\'s running transfers failed: interrupted and leaves another node alone', async () => {
    process.env.BOSUN_NODE_ID = 'node-a';
    const db = new FakeDb();
    const store = createTransferStore(db);
    const a = await store.create(input, 1000);
    const b = await store.create({ ...input, from: { serverId: 's3', path: '/other' } }, 1001);
    await store.markRunning(a.id, 1002);
    await store.markRunning(b.id, 1003);
    process.env.BOSUN_NODE_ID = 'node-b';
    const other = await store.create(input, 1004);
    await store.markRunning(other.id, 1005);

    const recovered = await store.recoverInterrupted('node-a', 2000);
    expect(recovered).toBe(2);
    const first = await store.get(a.id);
    expect(first?.status).toBe('failed');
    expect(first?.result?.verified).toBe(false);
    expect(first?.result?.sourceKept).toBe(true);
    expect(first?.message).toContain('Interrupted');
    expect((await store.get(other.id))?.status).toBe('running');
  });

  it('keeps the staging folder recorded before the restart and names it in the interrupted result', async () => {
    process.env.BOSUN_NODE_ID = 'node-a';
    const db = new FakeDb();
    const store = createTransferStore(db);
    const job = await store.create(input, 1000);
    await store.markRunning(job.id, 1001);
    const record = (await store.get(job.id))!;
    const staging = '/dest/.bosun-transfer-job-1';
    // The engine stores the staging folder as soon as it creates it, long before the result is final.
    await store.setResult(job.id, {
      ...interruptedShape(record),
      copied: 3,
      leftovers: [{ serverId: 's2', path: staging, reason: 'the hidden staging folder of a copy that has not finished' }],
    });

    await store.recoverInterrupted('node-a', 2000);

    const failed = await store.get(job.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.result?.leftovers).toEqual([
      { serverId: 's2', path: staging, reason: 'the hidden staging folder of a copy that has not finished' },
    ]);
    expect(failed?.result?.warnings).toContain(`A partial copy was left at ${staging} on s2; it is safe to delete`);
    expect(failed?.message).toContain('Interrupted');
  });

  it('counts active transfers per server for the concurrency limit', async () => {
    process.env.BOSUN_NODE_ID = 'node-a';
    const db = new FakeDb();
    const store = createTransferStore(db);
    await store.create(input, 1000);
    await store.create({ ...input, from: { serverId: 's3', path: '/x' }, to: { serverId: 's2', dir: '/y' } }, 1001);
    expect(await store.activeCount('s2')).toBe(2);
    expect(await store.activeCount('s1')).toBe(1);
    expect(await store.activeCount('s9')).toBe(0);
  });

  it('reports a cancellation requested by another node on the next progress update', async () => {
    process.env.BOSUN_NODE_ID = 'node-a';
    const db = new FakeDb();
    const store = createTransferStore(db);
    const row = await store.create(input, 1000);
    await store.markRunning(row.id, 1001);
    expect(await store.requestCancel(row.id)).toBe(true);
    const state = await store.progress(row.id, { filesDone: 0, filesTotal: 2, bytesDone: 0, bytesTotal: 10, current: 'a' }, 1002);
    expect(state.cancelRequested).toBe(true);
    expect(state.stillRunning).toBe(true);
  });

  it('expires a transfer nobody has updated for the stale window', async () => {
    process.env.BOSUN_NODE_ID = 'node-a';
    const db = new FakeDb();
    const store = createTransferStore(db);
    const row = await store.create(input, 1000);
    await store.markRunning(row.id, 1001);
    expect(await store.expireStale(1001 + 11 * 60 * 1000)).toBe(1);
    expect((await store.get(row.id))?.message).toContain('lost contact');
  });
});

describe('rewriting a finished job after a manual delete', () => {
  it('sets the status, result and message together, and refuses a job that is still running', async () => {
    const db = new FakeDb();
    const store = createTransferStore(db);
    const record = await store.create(input, 1000);
    const done = { ...interruptedShape(record), verified: true } as Parameters<typeof store.setOutcome>[2];
    expect(await store.setOutcome(record.id, 'done', done, 'Deleted', 2000)).toBe(false);
    await store.markRunning(record.id, 1001);
    await store.finish(record.id, 'failed', done, 'Failed: cannot delete the item', 2001);
    expect(await store.setOutcome(record.id, 'done', done, 'Copied and verified; the original was deleted', 2002)).toBe(true);
    const saved = await store.get(record.id);
    expect(saved?.status).toBe('done');
    expect(saved?.message).toBe('Copied and verified; the original was deleted');
    expect(saved?.result?.verified).toBe(true);
  });
});
