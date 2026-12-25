import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Each node records where it runs in `update.node.<node>`, and another node shows that record on Settings → Updates.
 * A node that found nothing also records why, so the message can say what to do.
 */

const state = vi.hoisted(() => ({
  stored: null as string | null,
  lookup: { serverId: null, reason: null } as { serverId: string | null; reason: Record<string, unknown> | null },
  lookupError: null as null | Error,
  rows: [] as { key: string; value: string }[],
}));

vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: {
    execute: async (_sql: string, params: unknown[]) => { state.stored = String(params[1]); },
    query: async () => ({ columns: ['key', 'value'], types: [], values: state.rows.map(r => [r.key, r.value]) }),
  },
  rowsToObjects: (r: { columns: string[]; values: unknown[][] }) => r.values.map(v => ({ key: v[0], value: v[1] })),
}));
vi.mock('@/lib/db/migrations', () => ({ getConfig: async () => null, setConfig: async () => undefined }));
vi.mock('@/lib/network/node-host', () => ({
  nodeName: () => 'node0',
  ownContainerIds: () => ['d'.repeat(64)],
  detectNodeHostWithReason: async () => {
    if (state.lookupError) throw state.lookupError;
    return state.lookup;
  },
}));

beforeEach(() => {
  state.stored = null;
  state.rows = [];
  state.lookup = { serverId: null, reason: null };
  state.lookupError = null;
  process.env.BOSUN_COMMIT = 'abcdef1234567890';
});

describe('the record a node writes about itself', () => {
  it('records the server and container when it found them, with no reason', async () => {
    state.lookup = { serverId: 's1', reason: null };
    const { recordSelf } = await import('./nodes');
    const rec = await recordSelf();
    expect(rec).toMatchObject({ server_id: 's1', container_id: 'd'.repeat(64) });
    expect(rec).not.toHaveProperty('reason');
    expect(JSON.parse(state.stored!)).toEqual({
      server_id: 's1', container_id: 'd'.repeat(64), commit: 'abcdef1234567890', at: expect.any(String),
    });
  });

  it('records why it found no server, as an optional field', async () => {
    state.lookup = { serverId: null, reason: { no_access: ['node1'], asked: 2 } };
    const { recordSelf } = await import('./nodes');
    await recordSelf();
    const stored = JSON.parse(state.stored!);
    expect(stored).toMatchObject({ server_id: null, reason: { no_access: ['node1'], asked: 2 } });
    // An older build reads the four fields it knows and ignores the rest.
    expect(stored).toMatchObject({ server_id: null, container_id: 'd'.repeat(64), commit: 'abcdef1234567890', at: expect.any(String) });
  });

  it('records a failed lookup without the error text, and warns instead', async () => {
    state.lookupError = new Error('rqlite query failed: no leader at 10.0.0.1:4001');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { recordSelf } = await import('./nodes');
      await recordSelf();
      const stored = JSON.parse(state.stored!);
      expect(stored).toMatchObject({ server_id: null, reason: { lookup_failed: true } });
      expect(state.stored).not.toContain('no leader');
      expect(state.stored).not.toContain('10.0.0.1');
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0].join(' '))).toContain('no leader');
    } finally {
      warn.mockRestore();
    }
  });

  it('records that Bosun could not tell which container it runs in', async () => {
    state.lookup = { serverId: null, reason: { no_container: true } };
    const { recordSelf } = await import('./nodes');
    await recordSelf();
    expect(JSON.parse(state.stored!)).toMatchObject({ server_id: null, reason: { no_container: true } });
  });

  it('writes nothing but the record: no secrets, no command output', async () => {
    state.lookup = { serverId: null, reason: { unreachable: ['node2'] } };
    const { recordSelf } = await import('./nodes');
    await recordSelf();
    const keys = Object.keys(JSON.parse(state.stored!)).sort();
    expect(keys).toEqual(['at', 'commit', 'container_id', 'reason', 'server_id']);
    expect(state.stored).not.toMatch(/password|private|key|Error:|permission denied/i);
  });

  it('reads a record an older build wrote (no reason field)', async () => {
    state.rows = [{ key: 'update.node.node1', value: JSON.stringify({ server_id: 's2', container_id: 'e'.repeat(64), commit: 'abc', at: 'now' }) }];
    const { records } = await import('./nodes');
    expect((await records()).get('node1')).toEqual({ server_id: 's2', container_id: 'e'.repeat(64), commit: 'abc', at: 'now' });
  });
});
