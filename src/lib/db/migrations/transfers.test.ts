import { describe, expect, it } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';
import { TRANSFER_LIMIT_DEFAULTS } from '@/lib/transfer/limit-defaults';

describe('cross-server transfer migration', () => {
  const migration = MIGRATIONS.find(m => m.name === 'cross_server_transfers');
  const sql = migration?.statements.join('\n') ?? '';

  it('is the newest migration and the schema version the build expects', () => {
    expect(migration).toBeDefined();
    expect(migration!.version).toBe(42);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(44);
    expect(SCHEMA_VERSION).toBe(44);
  });

  it('creates the transfers table with the job state and result columns', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS transfers');
    for (const column of ['from_server_id', 'from_path', 'to_server_id', 'to_dir', 'mode', 'conflict', 'status', 'phase', 'node', 'result', 'manifest', 'cancel_requested', 'created_at', 'updated_at', 'finished_at']) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain("CHECK (status IN ('queued', 'running', 'verifying', 'deleting', 'done', 'failed', 'cancelled'))");
    expect(CORE_TABLES).toContain('transfers');
  });

  it('seeds the documented transfer limits', () => {
    for (const [key, value] of TRANSFER_LIMIT_DEFAULTS) {
      expect(sql).toContain(`'${key}'`);
      expect(sql).toContain(`'${value}'`);
    }
  });
});
