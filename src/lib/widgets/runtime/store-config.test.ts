import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.fn();
const execute = vi.fn();
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { query: (...a: unknown[]) => query(...a), execute: (...a: unknown[]) => execute(...a) },
  rowsToObjects: (r: { values?: unknown[][] }) => (r.values ?? []).map(v => ({ config: v[0] })),
}));
const logAudit = vi.fn();
vi.mock('@/lib/audit/logger', () => ({ logAudit: (...a: unknown[]) => logAudit(...a), AuditActions: { WIDGET_SETTINGS: 'widget.settings' } }));

import { storeActionConfig, mergeConfig, parseActionJson, MAX_CONFIG_STORE_BYTES } from './store-config';

const output = (over: Record<string, unknown> = {}) => JSON.stringify({ scanned_at: '2026-12-01T00:00:00Z', backends: [{ id: 'libvirt' }], usable: ['libvirt'], usable_count: 1, usable_csv: 'libvirt', host: { kvm: true }, secret_extra: 'no', ...over });

beforeEach(() => {
  query.mockReset();
  execute.mockReset();
  logAudit.mockReset();
  query.mockResolvedValue({ values: [['{"vm":{"old":1},"other":2}']] });
  execute.mockResolvedValue({});
  logAudit.mockResolvedValue(undefined);
});

const map = { 'vm.scanned_at': 'scanned_at', 'vm.backends': 'backends', 'vm.usable_count': 'usable_count' };

describe('an action that stores into the widget settings', () => {
  it('writes only the mapped keys into the right instance, then drops its data and asks for a poll', async () => {
    const r = await storeActionConfig({ serverId: 's1', widgetType: 'vm', widgetId: 'w1', actionId: 'scan', configMap: map, stdout: output(), userId: 'u1' });
    expect(r).toEqual({ ok: true, keys: ['vm.scanned_at', 'vm.backends', 'vm.usable_count'] });
    const update = execute.mock.calls.find(c => String(c[0]).startsWith('UPDATE widgets'));
    expect(update).toBeTruthy();
    const config = JSON.parse(String(update![1][0]));
    expect(config).toEqual({ vm: { old: 1, scanned_at: '2026-12-01T00:00:00Z', backends: [{ id: 'libvirt' }], usable_count: 1 }, other: 2 });
    expect(config.secret_extra).toBeUndefined();
    const del = execute.mock.calls.find(c => String(c[0]).startsWith('DELETE FROM host_snapshots'));
    expect(del).toBeTruthy();
    const poll = execute.mock.calls.find(c => String(c[0]).includes('poll_requested_at'));
    expect(poll).toBeTruthy();
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'widget.settings', details: expect.stringContaining('"keys":["vm.scanned_at","vm.backends","vm.usable_count"]') }));
  });

  it('refuses to run without a widget instance', async () => {
    const r = await storeActionConfig({ serverId: 's1', widgetType: 'vm', widgetId: undefined, actionId: 'scan', configMap: map, stdout: output() });
    expect(r.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses an output larger than the limit, and writes nothing', async () => {
    const big = 'x'.repeat(MAX_CONFIG_STORE_BYTES);
    const r = await storeActionConfig({ serverId: 's1', widgetType: 'vm', widgetId: 'w1', actionId: 'scan', configMap: { 'vm.blob': 'blob' }, stdout: JSON.stringify({ blob: big }) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('larger than');
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses when the script printed none of the mapped fields', async () => {
    const r = await storeActionConfig({ serverId: 's1', widgetType: 'vm', widgetId: 'w1', actionId: 'scan', configMap: map, stdout: '{"other":1}' });
    expect(r.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses a widget that no longer exists', async () => {
    query.mockResolvedValue({ values: [] });
    const r = await storeActionConfig({ serverId: 's1', widgetType: 'vm', widgetId: 'w9', actionId: 'scan', configMap: map, stdout: output() });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('no longer exists');
  });

  it('reads the JSON object after protocol lines', () => {
    expect(parseActionJson('[step] looking\n{"a":1}\nDONE\n')).toEqual({ a: 1 });
    expect(parseActionJson('not json')).toBeNull();
  });

  it('merges dotted keys without reaching the prototype', () => {
    expect(mergeConfig({ a: 1 }, { 'vm.at': 2, '__proto__.polluted': true })).toEqual({ a: 1, vm: { at: 2 } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
