import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  resolveCalls: [] as unknown[][],
  resolveImpl: async (...args: unknown[]) => { void args; return { name: 'vm/login', value: 'Zq7!from-secret', length: 15 }; },
  prepared: [] as unknown[],
  startJob: [] as { params: Record<string, unknown>; scrub?: string[] }[],
  audit: [] as { status: string; details: string }[],
  SecretError: class SecretError extends Error {
    status: number;
    code: string;
    constructor(message: string, status = 403, code = 'SECRET_DENIED') { super(message); this.status = status; this.code = code; }
  },
}));

vi.mock('@/lib/audit/logger', () => ({
  logAudit: async (entry: { status: string; details: string }) => { state.audit.push(entry); },
  AuditActions: { WIDGET_ACTION: 'widget.action', SECRET_USE: 'secret.use', SECRET_USE_DENIED: 'secret.use_denied' },
}));
vi.mock('@/lib/db/rqlite-client', () => ({
  rqlite: { execute: async () => undefined, query: async () => ({ values: [] }) },
  rowsToObjects: () => [],
}));
vi.mock('@/lib/widgets/runtime/invalidate', () => ({
  invalidateActionDatasets: async () => undefined,
  invalidateServerPackageData: async () => undefined,
}));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadInstance: async () => null,
  prepareScriptAction: async (_serverId: string, _loaded: unknown, _action: unknown, rawParams: unknown) => {
    state.prepared.push(rawParams);
    return { scriptId: 'create_cloud', args: { password_hash: (rawParams as Record<string, unknown>)?.password }, credentials: {} };
  },
  runScript: async () => ({ success: true, stdout: 'DONE ok', stderr: '', exitCode: 0, timedOut: false, protocol: { done: 'ok', error: null, steps: [], lines: [], progress: null } }),
  runAction: async () => ({ success: true, stdout: '', stderr: '', exitCode: 0, timedOut: false }),
  runRegistryAction: async () => ({ success: true, stdout: '', stderr: '', exitCode: 0, timedOut: false }),
}));
vi.mock('@/lib/widgets/jobs/runtime', () => ({
  startJob: async (input: { params: Record<string, unknown>; scrub?: string[] }) => {
    state.startJob.push(input);
    return { job: { id: 'job-1', status: 'running' } };
  },
}));
vi.mock('@/lib/secrets/store', () => ({
  resolveSecretRef: (...args: unknown[]) => { state.resolveCalls.push(args); return state.resolveImpl(args[0], args[1]); },
  SecretError: state.SecretError,
}));

import { runWidgetAction } from './run-action';

const auth = { userId: 'u1', username: 'u1', role: 'operator', authType: 'session' } as never;
const action = {
  id: 'create_cloud', kind: 'script', script: 'create_cloud', as: 'service', command: '', timeoutSec: 60,
  params: { name: { type: 'string', maxLength: 63 }, password: { type: 'text', maxLength: 128, maxLines: 1 } },
  variants: [{ script: 'create_cloud', args: { password_hash: 'param.password' } }],
  result: 'toast', after: 'none', job: true,
} as never;
const loaded = {
  type: 'vm', packageId: 'vm',
  spec: {
    actions: [action],
    scripts: { create_cloud: { as: 'service', linux: 'scripts/create-cloud.sh', params: { password_hash: { type: 'text', maxLength: 200, maxLines: 1, hash: 'sha512-crypt' } } } },
  },
  network: [], credentials: [],
} as never;

beforeEach(() => {
  state.resolveCalls = [];
  state.resolveImpl = async () => ({ name: 'vm/login', value: 'Zq7!from-secret', length: 15 });
  state.prepared = [];
  state.startJob = [];
  state.audit = [];
});

describe('a VM create action with a secret handle', () => {
  it('resolves and hashes the value while the record keeps the handle and the log hides the value', async () => {
    const res = await runWidgetAction(auth, 'srv-1', loaded, action, { params: { name: 'web-1', password: 'secret:vm/login' } }, { ip: '10.0.0.5' });
    expect(res.status).toBe(202);

    expect(state.resolveCalls).toEqual([['secret:vm/login', expect.objectContaining({
      sink: 'vm.cloud_init', serverId: 'srv-1', target: 'web-1', principal: auth, ip: '10.0.0.5',
    })]]);
    // The script preparation receives the resolved value, which the real step hashes before the script sees it.
    expect(state.prepared[0]).toEqual({ name: 'web-1', password: 'Zq7!from-secret' });
    // The job record keeps the handle, and the log is told to hide the resolved value.
    expect(state.startJob[0].params).toEqual({ name: 'web-1', password: 'secret:vm/login' });
    expect(state.startJob[0].scrub).toContain('Zq7!from-secret');

    const audit = JSON.stringify(state.audit);
    expect(audit).toContain('secret:vm/login');
    expect(audit).not.toContain('Zq7!from-secret');
    expect(JSON.stringify(state.startJob[0].params)).not.toContain('Zq7!from-secret');
  });

  it('fails closed when the secret is refused, and does not start the job or run the script', async () => {
    state.resolveImpl = async () => { throw new state.SecretError('This secret can only be used on its own server.', 403, 'SECRET_SERVER'); };
    const res = await runWidgetAction(auth, 'srv-2', loaded, action, { params: { name: 'web-1', password: 'secret:vm/login' } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { message: 'This secret can only be used on its own server.' } });
    expect(state.prepared).toEqual([]);
    expect(state.startJob).toEqual([]);
    expect(JSON.stringify(state.audit)).not.toContain('Zq7!from-secret');
  });

  it('does not resolve a literal password and still passes it through as before', async () => {
    const res = await runWidgetAction(auth, 'srv-1', loaded, action, { params: { name: 'web-1', password: 'hunter2' } });
    expect(res.status).toBe(202);
    expect(state.resolveCalls).toEqual([]);
    expect(state.prepared[0]).toEqual({ name: 'web-1', password: 'hunter2' });
    expect(state.startJob[0].params).toEqual({ name: 'web-1', password: 'hunter2' });
  });

  it('does not resolve a handle in a parameter that is not hashed', async () => {
    const res = await runWidgetAction(auth, 'srv-1', loaded, action, { params: { name: 'web-1', note: 'secret:vm/login' } });
    // unsealParams refuses a handle that no sink resolved, so it never reaches the script as literal text.
    expect(res.status).toBe(409);
    expect(state.resolveCalls).toEqual([]);
    expect(state.startJob).toEqual([]);
  });
});
