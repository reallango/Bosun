import { describe, it, expect } from 'vitest';
import { CORE_TABLES, MIGRATIONS, SCHEMA_VERSION } from './index';

describe('the container_gates migration', () => {
  const m = MIGRATIONS.find(x => x.name === 'container_gates')!;
  const sql = m?.statements.join('\n') ?? '';

  it('comes last, after the schedules and credentials migrations', () => {
    expect(m).toBeDefined();
    expect(m.version).toBe(23);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(24);
    expect(MIGRATIONS.filter(x => x.version === 23)).toHaveLength(1);
    expect(new Set(MIGRATIONS.map(x => x.version)).size).toBe(MIGRATIONS.length);
  });

  it('creates the table with the config, the state, the widget and the creator', () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS container_gates/);
    for (const column of [
      'server_id', 'widget_type', 'resource_kind', 'resource_name', 'url', 'network', 'interval_s', 'timeout_s',
      'fail_after', 'recover_after', 'accept', 'enabled', 'consecutive_fail', 'consecutive_ok', 'last_checked_at',
      'last_ok_at', 'last_result', 'held', 'held_at', 'paused_reason',
      'created_by_type', 'created_by_id', 'created_by_name', 'created_at', 'updated_at',
    ]) {
      expect(sql, column).toMatch(new RegExp(`\\b${column}\\b`));
    }
  });

  it('indexes the server and keeps one gate per container on it', () => {
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_container_gates_server ON container_gates\(server_id\)/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS idx_container_gates_resource ON container_gates\(server_id, resource_name\)/);
  });

  it('adds the action-failure columns in the following migration', () => {
    const next = MIGRATIONS.find(x => x.name === 'container_gate_action_failures')!;
    const alter = next.statements.join('\n');
    expect(next.version).toBe(24);
    expect(alter).toMatch(/ADD COLUMN action_fail_action/);
    expect(alter).toMatch(/ADD COLUMN action_fail_count/);
    expect(alter).toMatch(/ADD COLUMN action_fail_notice_at/);
  });

  it('is part of the core schema, so an old database is refused rather than half-upgraded', () => {
    expect(CORE_TABLES).toContain('container_gates');
  });
});
