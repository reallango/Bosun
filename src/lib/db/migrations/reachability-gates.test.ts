import { describe, it, expect } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION, V26_COPY_CONTAINER_GATES } from './index';


const sqlOf = (name: string) => MIGRATIONS.find(x => x.name === name)!.statements.join(';\n');

describe('the reachability_gates migration', () => {
  const m = MIGRATIONS.find(x => x.name === 'reachability_gates')!;
  // The row copy lives in the data step (it reads container_gates, which a re-run may already have dropped).
  const sql = [...m.statements, ...V26_COPY_CONTAINER_GATES].join('\n');

  it('stays in history with later migrations after it', () => {
    expect(m).toBeDefined();
    expect(m.version).toBe(26);
    expect(MIGRATIONS[MIGRATIONS.length - 1].version).toBe(48);
    expect(SCHEMA_VERSION).toBe(48);
    expect(MIGRATIONS.filter(x => x.version === 26)).toHaveLength(1);
    expect(new Set(MIGRATIONS.map(x => x.version)).size).toBe(MIGRATIONS.length);
  });

  it('rebuilds the table with a generic kind and one options object', () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS reachability_gates/);
    for (const column of [
      'server_id', 'widget_type', 'resource_kind', 'resource_name', 'url', 'options', 'interval_s', 'timeout_s',
      'fail_after', 'recover_after', 'accept', 'enabled', 'consecutive_fail', 'consecutive_ok', 'last_checked_at',
      'last_ok_at', 'last_result', 'held', 'held_at', 'paused_reason',
      'action_fail_action', 'action_fail_count', 'action_fail_notice_at',
      'created_by_type', 'created_by_id', 'created_by_name', 'created_at', 'updated_at',
    ]) {
      expect(sql, column).toMatch(new RegExp(`\\b${column}\\b`));
    }
    expect(sql).not.toMatch(/\n\s*network\s+TEXT/);
  });

  it('indexes the server and keeps one gate per resource kind and name', () => {
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_reachability_gates_server ON reachability_gates\(server_id\)/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS idx_reachability_gates_resource ON reachability_gates\(server_id, resource_kind, resource_name\)/);
  });

  it('copies every row from the old table and moves a stored network into options', () => {
    expect(sql).toMatch(/INSERT OR IGNORE INTO reachability_gates \(/);
    expect(sql).toMatch(/SELECT id, server_id, widget_type, resource_kind, resource_name, url,/);
    expect(sql).toMatch(/json_object\('network', network\)/);
    expect(sql).toMatch(/FROM container_gates/);
    expect(sql).toMatch(/DROP TABLE container_gates/);
    for (const column of ['consecutive_fail', 'consecutive_ok', 'held', 'held_at', 'paused_reason', 'action_fail_count', 'created_by_name']) {
      expect(sql, column).toMatch(new RegExp(`\\b${column}\\b`));
    }
  });

  it('is part of the core schema, so an old database is refused rather than half-upgraded', () => {
    expect(CORE_TABLES).toContain('reachability_gates');
    expect(CORE_TABLES).not.toContain('container_gates');
  });
});

describe('the original container-gate migrations stay in history', () => {
  it('still create the table V26 rebuilds', () => {
    const create = sqlOf('container_gates');
    expect(create).toMatch(/CREATE TABLE IF NOT EXISTS container_gates/);
    const failures = sqlOf('container_gate_action_failures');
    expect(failures).toMatch(/ADD COLUMN action_fail_action/);
    expect(failures).toMatch(/ADD COLUMN action_fail_count/);
    expect(failures).toMatch(/ADD COLUMN action_fail_notice_at/);
  });
});
