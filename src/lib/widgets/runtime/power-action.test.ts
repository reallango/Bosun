import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

const state = vi.hoisted(() => ({
  calls: [] as unknown[][],
  invalidated: [] as unknown[][],
  outcome: { ok: true, action: 'restart' } as { ok: boolean; action?: string; response?: NextResponse },
  executed: [] as unknown[][],
  scriptResults: [] as unknown[],
  scriptsRun: [] as string[],
  prepared: [] as unknown[][],
  audits: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/servers/power', () => ({
  performServerPower: async (...args: unknown[]) => { state.calls.push(args); return state.outcome; },
}));

const guard = vi.hoisted(() => ({
  calls: [] as unknown[][],
  response: null as NextResponse | null,
  /** The instances could not be read (the database query threw): the check itself failed. */
  throws: false,
}));
vi.mock('@/lib/servers/busy-guard', () => ({
  guardHostBusy: async (...args: unknown[]) => {
    guard.calls.push(args);
    if (guard.throws) throw new Error('rqlite: no leader');
    return guard.response;
  },
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { execute: async (...args: unknown[]) => { state.executed.push(args); }, query: async () => ({ values: [] }) },
}));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async (entry: Record<string, unknown>) => { state.audits.push(entry); },
  AuditActions: { WIDGET_ACTION: 'widget.action' },
}));
vi.mock('@/lib/widgets/runtime/invalidate', () => ({
  invalidateActionDatasets: async () => undefined,
  invalidateServerPackageData: async (...args: unknown[]) => { state.invalidated.push(args); },
}));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadInstance: async () => null,
  loadServer: async () => ({ id: 's1', platform: 'linux' }),
  prepareScriptAction: async (_serverId: string, _loaded: unknown, action: { id: string; script?: string }, rawParams: unknown) => {
    state.prepared.push([action.id, rawParams]);
    return { scriptId: action.script ?? action.id, args: {}, credentials: {} };
  },
  runScript: async (_serverId: string, _loaded: unknown, scriptId: string) => {
    state.scriptsRun.push(scriptId);
    return state.scriptResults.shift();
  },
  runAction: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, success: true }),
  runRegistryAction: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, success: true }),
}));

import { followUpOutcome, pendingChange, runWidgetAction } from './run-action';

const auth = { userId: 'u1', role: 'operator', authType: 'session' } as never;
const action = {
  id: 'restart_now', label: 'Restart now', permission: 'power.restart', kind: 'power', power: 'restart',
  as: 'service', command: '', params: {}, timeoutSec: 30,
  confirm: { title: 'Restart {server.name}?', destructive: true }, result: 'toast', after: 'none',
} as never;
const loaded = { type: 'updates', packageId: 'updates', spec: { actions: [action] }, network: [], credentials: [] } as never;

beforeEach(() => {
  state.calls = [];
  state.invalidated = [];
  state.outcome = { ok: true, action: 'restart' };
  state.executed = [];
  state.scriptResults = [];
  state.scriptsRun = [];
  state.prepared = [];
  state.audits = [];
  guard.calls = [];
  guard.response = null;
  guard.throws = false;
});

describe('the instance label of a widget action run', () => {
  const details = () => JSON.parse(String(state.audits[0]?.details));

  it('is stamped on the audit entry of the run', async () => {
    const res = await runWidgetAction(auth, 's1', loaded, action, { confirm: true, instance_id: 'lab-a' });
    expect(res.status).toBe(200);
    expect(details()).toMatchObject({ widget: 'updates', action: 'restart_now', instance_id: 'lab-a' });
  });

  it('adds nothing when the caller gives none', async () => {
    await runWidgetAction(auth, 's1', loaded, action, { confirm: true });
    expect(details()).not.toHaveProperty('instance_id');
  });

  it('is refused with 400 before anything runs', async () => {
    const res = await runWidgetAction(auth, 's1', loaded, action, { confirm: true, instance_id: 'Lab A' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: 'INVALID_PARAMS' });
    expect(state.calls).toEqual([]);
    expect(state.audits).toEqual([]);
  });
});

describe('a widget power action', () => {
  it('goes through the shared server restart, drops stale package data and asks the poller to look again', async () => {
    const before = Date.now();
    const res = await runWidgetAction(auth, 's1', loaded, action, { confirm: true }, { ip: '10.0.0.5' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ data: { success: true, action: 'restart' } });
    expect(state.calls).toEqual([[auth, 's1', 'restart', true, '10.0.0.5', { allowOverride: false, overrideBusy: undefined, overrideText: undefined }]]);
    expect(state.invalidated).toEqual([['s1']]);
    expect(state.executed).toHaveLength(1);
    const [sql, params] = state.executed[0] as [string, unknown[]];
    expect(sql).toBe('UPDATE servers SET poll_requested_at = ? WHERE id = ?');
    expect(params[1]).toBe('s1');
    // The command returns before the host goes down: the forced poll waits for it to come back.
    expect(params[0]).toBeGreaterThanOrEqual(before + 10_000);
  });

  it('does not ask for a poll after a shutdown', async () => {
    state.outcome = { ok: true, action: 'shutdown' };
    const res = await runWidgetAction(auth, 's1', loaded, { ...(action as object), power: 'shutdown' } as never, { confirm: true });
    expect(res.status).toBe(200);
    expect(state.invalidated).toEqual([['s1']]);
    expect(state.executed).toEqual([]);
  });

  it('returns the shared path refusal unchanged (denied or sudo required)', async () => {
    const denied = NextResponse.json({ error: { message: 'Passwordless sudo is required for the SSH user', code: 'SUDO_REQUIRED' } }, { status: 412 });
    state.outcome = { ok: false, response: denied };
    const res = await runWidgetAction(auth, 's1', loaded, action, { confirm: true });
    expect(res.status).toBe(412);
    expect(await res.json()).toMatchObject({ error: { code: 'SUDO_REQUIRED' } });
    expect(state.invalidated).toEqual([]);
    expect(state.executed).toEqual([]);
  });
});

describe('a network action that lost its SSH session after applying', () => {
  const hostAction = {
    id: 'bridge_create', label: 'Create bridge', permission: 'vm.network', kind: 'script', as: 'service',
    script: 'net_host', command: '', params: { confirm_sec: { type: 'number', default: 180 } }, timeoutSec: 60,
    confirm: { title: 'Create {name}?', destructive: true }, result: 'toast', after: 'none', followUp: 'net_confirm',
  } as never;
  const confirmAction = {
    id: 'net_confirm', label: 'Keep network change', permission: 'vm.network', kind: 'script', as: 'service',
    script: 'net_confirm', command: '', params: { access: { type: 'string', default: 'direct' }, token: { type: 'string', default: '' } }, timeoutSec: 30,
    result: 'toast', after: 'none',
  } as never;
  const spec = { actions: [hostAction, confirmAction] } as never;

  it('reports the applied change as kept when a new connection confirms it', async () => {
    state.scriptResults = [
      { stdout: 'PENDING tok-dropped 15\n[step] creating bridge br0\n', stderr: '', exitCode: -1, timedOut: false, success: false, protocol: { steps: ['creating bridge br0'], progress: null, done: null, error: null, lines: [] } },
      { stdout: 'DONE Kept the pending network change.\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'Kept the pending network change.', error: null, lines: [] } },
    ];
    const res = await runWidgetAction(auth, 's1', { type: 'vm', packageId: 'vm', spec, network: [], credentials: [] } as never, hostAction, { params: { name: 'br0', confirm_sec: 15 } });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.success).toBe(true);
    expect(body.data.message).toContain('applied before the connection dropped');
    expect(body.data.followUp).toMatchObject({ action: 'net_confirm', success: true });
    expect(state.scriptsRun).toEqual(['net_host', 'net_confirm']);
  });

  it('retries the confirmation after a transient connection failure', async () => {
    state.scriptResults = [
      { stdout: 'PENDING tok-retry 15\n', stderr: '', exitCode: -1, timedOut: false, success: false, protocol: { steps: [], progress: null, done: null, error: null, lines: [] } },
      { stdout: '', stderr: '', exitCode: -1, timedOut: false, success: false, protocol: { steps: [], progress: null, done: null, error: null, lines: [] } },
      { stdout: 'DONE Kept the pending network change.\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'Kept the pending network change.', error: null, lines: [] } },
    ];
    const res = await runWidgetAction(auth, 's1', { type: 'vm', packageId: 'vm', spec, network: [], credentials: [] } as never, hostAction, { params: { name: 'br0', confirm_sec: 15 } });
    const body = await res.json();
    expect(body.data.success).toBe(true);
    expect(body.data.followUp).toMatchObject({ action: 'net_confirm', success: true });
    expect(state.scriptsRun).toEqual(['net_host', 'net_confirm', 'net_confirm']);
  });

  it('does not run a follow-up when the dropped action never staged a change', async () => {
    state.scriptResults = [
      { stdout: '', stderr: '', exitCode: -1, timedOut: false, success: false, protocol: { steps: [], progress: null, done: null, error: null, lines: [] } },
    ];
    const res = await runWidgetAction(auth, 's1', { type: 'vm', packageId: 'vm', spec, network: [], credentials: [] } as never, hostAction, { params: { name: 'br0', confirm_sec: 15 } });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.success).toBe(false);
    expect(body.data.followUp).toBeUndefined();
    expect(body.data.message).toBeNull();
    expect(state.scriptsRun).toEqual(['net_host']);
  });

  it('reports a no-rollback Linux bridge create as plain success without net_confirm', async () => {
    state.scriptResults = [
      { stdout: 'DONE The bridge br0 was created.\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'The bridge br0 was created.', error: null, lines: [] } },
    ];
    const res = await runWidgetAction(auth, 's1', { type: 'vm', packageId: 'vm', spec, network: [], credentials: [] } as never, hostAction, { params: { name: 'br0' } });
    const body = await res.json();
    expect(body.data.success).toBe(true);
    expect(body.data.message).toBe('The bridge br0 was created.');
    expect(body.data.followUp).toBeUndefined();
    expect(state.scriptsRun).toEqual(['net_host']);
  });

  it('reports a no-rollback Hyper-V internal switch as plain success without net_confirm', async () => {
    const switchAction = { ...(hostAction as object), id: 'switch_create', script: 'net_switch' } as never;
    state.scriptResults = [
      { stdout: 'DONE The Internal switch bosun-t5 was created.\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'The Internal switch bosun-t5 was created.', error: null, lines: [] } },
    ];
    const res = await runWidgetAction(auth, 's1', { type: 'vm', packageId: 'vm', spec, network: [], credentials: [] } as never, switchAction, { params: { name: 'bosun-t5' } });
    const body = await res.json();
    expect(body.data.success).toBe(true);
    expect(body.data.message).toBe('The Internal switch bosun-t5 was created.');
    expect(body.data.followUp).toBeUndefined();
    expect(state.scriptsRun).toEqual(['net_switch']);
  });

  it('confirms a staged change with the token the script printed', async () => {
    state.scriptResults = [
      { stdout: 'PENDING tok-123 30\nDONE The change was applied; it is kept only after a new SSH connection confirms it (net_confirm) within 30s.\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'The change was applied; it is kept only after a new SSH connection confirms it (net_confirm) within 30s.', error: null, lines: [] } },
      { stdout: 'DONE Kept the pending network change (bridge_create br0).\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'Kept the pending network change (bridge_create br0).', error: null, lines: [] } },
    ];
    const res = await runWidgetAction(auth, 's1', { type: 'vm', packageId: 'vm', spec, network: [], credentials: [] } as never, hostAction, { params: { name: 'br0', confirm_sec: 180 } });
    const body = await res.json();
    expect(body.data.success).toBe(true);
    expect(body.data.followUp).toMatchObject({ action: 'net_confirm', success: true });
    expect(state.scriptsRun).toEqual(['net_host', 'net_confirm']);
    expect(state.prepared[1]).toEqual(['net_confirm', { access: 'direct', token: 'tok-123' }]);
  });
});

describe('pendingChange', () => {
  it('reads only a staged PENDING token and ignores a later CONFIRMED', () => {
    expect(pendingChange('PENDING abc-1 180\nDONE applied\n')).toEqual({ token: 'abc-1', confirmSec: 180 });
    expect(pendingChange('PENDING abc-1 180\nCONFIRMED abc-1\nDONE nothing changed\n')).toBeNull();
    expect(pendingChange('PENDING abc-1 180\nCONFIRMED other\n')).toEqual({ token: 'abc-1', confirmSec: 180 });
    expect(pendingChange('DONE The bridge br0 was created.\n')).toBeNull();
  });
});

describe('followUpOutcome', () => {
  it('reads the route result envelope, not the old flat shape', () => {
    expect(followUpOutcome({ data: { success: true, message: 'kept' } })).toEqual({ success: true, message: 'kept' });
    expect(followUpOutcome({ data: { success: false, message: 'still pending' } })).toEqual({ success: false, message: 'still pending' });
    expect(followUpOutcome({ error: { message: 'not allowed' } })).toEqual({ success: false, message: 'not allowed' });
    expect(followUpOutcome({ success: true, message: 'flat is not the envelope' })).toEqual({ success: false, message: null });
    expect(followUpOutcome(null)).toEqual({ success: false, message: null });
  });
});

describe('a disruptive action and the busy guard', () => {
  const install = {
    id: 'install_updates', label: 'Install updates', permission: 'updates.install', kind: 'script', as: 'service',
    script: 'install', command: '', params: {}, timeoutSec: 600, disruptive: true, result: 'toast', after: 'none',
  } as never;
  const spec = { actions: [install], scripts: { install: { as: 'service', params: {} } } } as never;
  const run = (over: Record<string, unknown> = {}, opts: Record<string, unknown> = {}) => runWidgetAction(
    auth, 's1', { type: 'updates', packageId: 'updates', spec, network: [], credentials: [] } as never, install, { confirm: true, ...over }, opts,
  );

  it('asks the guard once, right before the script runs, and runs it when the host is free', async () => {
    state.scriptResults = [{ stdout: 'DONE Installed 3 updates.\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'Installed 3 updates.', error: null, lines: [] } }];
    const res = await run();
    expect(res.status).toBe(200);
    expect(guard.calls).toHaveLength(1);
    expect(guard.calls[0].slice(0, 2)).toEqual([auth, 's1']);
    expect(guard.calls[0][2]).toMatchObject({ action: 'install_updates', widgetType: 'updates', permission: 'updates.install', allowOverride: false });
    expect(state.scriptsRun).toEqual(['install']);
  });

  it('does not ask it for an action that is not disruptive', async () => {
    const plain = { ...(install as object), disruptive: undefined } as never;
    state.scriptResults = [{ stdout: 'DONE ok\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'ok', error: null, lines: [] } }];
    const res = await runWidgetAction(auth, 's1', { type: 'updates', packageId: 'updates', spec, network: [], credentials: [] } as never, plain, { confirm: true });
    expect(res.status).toBe(200);
    expect(guard.calls).toEqual([]);
    expect(state.scriptsRun).toEqual(['install']);
  });

  it('returns the refusal unchanged and runs nothing on the host', async () => {
    guard.response = NextResponse.json({ error: { message: 'Parity check is busy: 62% done.', code: 'HOST_BUSY' } }, { status: 409 });
    const res = await run();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'HOST_BUSY', message: 'Parity check is busy: 62% done.' } });
    expect(state.scriptsRun).toEqual([]);
    expect(state.audits).toEqual([]);
  });

  it('passes the override of the REST route through, and nothing for any other caller', async () => {
    state.scriptResults = [
      { stdout: 'DONE ok\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'ok', error: null, lines: [] } },
      { stdout: 'DONE ok\n', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { steps: [], progress: null, done: 'ok', error: null, lines: [] } },
    ];
    await run({ override_busy: true, override_text: 'tower' }, { allowOverride: true });
    expect(guard.calls[0][2]).toMatchObject({ allowOverride: true, overrideBusy: true, overrideText: 'tower' });
    // An MCP call, a schedule or an access request never sets allowOverride: the fields are inert for them.
    await run({ override_busy: true, override_text: 'tower' });
    expect(guard.calls[1][2]).toMatchObject({ allowOverride: false, overrideBusy: true, overrideText: 'tower' });
  });

  it('runs nothing when the check itself fails: a script action', async () => {
    guard.throws = true;
    await expect(run()).rejects.toThrow(/no leader/);
    expect(guard.calls).toHaveLength(1);
    expect(state.scriptsRun).toEqual([]);
    // The throw is recorded as a failed action, and nothing ran on the host.
    expect(state.audits.at(-1)).toMatchObject({ status: 'failure' });
  });

  it('runs nothing when the check itself fails: a command action', async () => {
    const command = {
      id: 'upgrade', label: 'Upgrade', permission: 'updates.install', kind: 'command', as: 'service',
      command: 'apt-get upgrade -y', commands: { linux: 'apt-get upgrade -y' }, params: {}, timeoutSec: 600,
      disruptive: true, result: 'toast', after: 'none',
    } as never;
    const commandSpec = { actions: [command], scripts: {} } as never;
    guard.throws = true;
    await expect(runWidgetAction(
      auth, 's1', { type: 'updates', packageId: 'updates', spec: commandSpec, network: [], credentials: [] } as never, command, { confirm: true },
    )).rejects.toThrow(/no leader/);
    expect(guard.calls).toHaveLength(1);
    expect(state.executed).toEqual([]);
    expect(state.audits.at(-1)).toMatchObject({ status: 'failure' });
  });

  it('leaves the check to the power path for a power action', async () => {
    const res = await runWidgetAction(auth, 's1', loaded, action, { confirm: true, override_busy: true, override_text: 'tower' }, { allowOverride: true });
    expect(res.status).toBe(200);
    expect(guard.calls).toEqual([]);
    // The shared path gets the override and asks the guard itself.
    expect(state.calls[0].slice(5)).toEqual([{ allowOverride: true, overrideBusy: true, overrideText: 'tower' }]);
  });
});
