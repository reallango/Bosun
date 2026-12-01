import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: string[] = [];
const audits: string[] = [];
let lastAction: { id: string; params: Record<string, unknown>; secrets?: Record<string, string> } | null = null;
let own: string[] = [];
const stacksSpec = {
  list: 'stacks', deploy: 'stack_deploy', guard: 'stack_guard_up', export: 'export_compose',
  fields: { id: 'ID', name: 'name', project: 'compose', service: 'service', state: 'state' },
};
const loaded = { spec: { stacks: stacksSpec, actions: [{ id: 'stack_deploy' }, { id: 'stack_guard_up' }, { id: 'stack_detach_up' }] } };

vi.mock('@/lib/db/rqlite-client', () => ({ rqlite: { query: async () => ({ values: [['docker_containers']] }) } }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: async (e: unknown) => { audits.push(JSON.stringify(e)); } }));
vi.mock('./self-import', () => ({
  beginSelfImport: async (r: { name: string; detach: boolean }) => { calls.push(`self-import ${r.name} detach=${r.detach}`); return true; },
  advanceSelfImport: async () => { calls.push('advance'); },
  cancelSelfImport: async () => undefined,
}));
vi.mock('@/lib/notifications/store', () => ({ notify: async (n: { title: string; message: string }) => { calls.push(`notify ${n.title}: ${n.message}`); } }));
vi.mock('@/lib/network/node-host', () => ({ ownContainerIds: () => own }));
vi.mock('@/lib/widgets/jobs/store', () => ({ getJob: async () => null }));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async () => loaded,
  loadRuntimeData: async () => ({ data: [
    { ID: 'aaa111', name: 'app-web-1', compose: 'app', service: 'web', state: 'running' },
    { ID: 'bbb222', name: 'bosun', compose: 'bosun', service: 'bosun', state: 'running' },
    { ID: 'ccc333', name: 'solo', compose: 'solo', service: 'solo', state: 'running' },
  ] }),
  loadDataset: async () => ({ data: [
    { name: 'app', source: 'editor' }, { name: 'bosun', source: 'git' }, { name: 'solo', source: 'editor' }, { name: 'ext', source: 'external' },
  ] }),
}));
vi.mock('@/lib/widgets/runtime/run-action', () => ({
  runWidgetAction: async (_a: unknown, _s: string, _l: unknown, action: { id: string }, body: { params: Record<string, unknown> }, opts?: { secrets?: Record<string, string> }) => {
    calls.push(`${action.id} ${String(body.params.name)}`);
    lastAction = { id: action.id, params: body.params, secrets: opts?.secrets };
    return new Response('{}', { status: 200 });
  },
}));
vi.mock('./client', () => ({
  getConnection: async () => ({ hasKey: true, url: 'https://portainer.example:9443', insecure: true, endpointId: 3 }),
  listStacks: async () => [
    { Id: 7, Name: 'app', EndpointId: 3, Env: [], GitConfig: null },
    { Id: 8, Name: 'bosun', EndpointId: 3, Env: [], GitConfig: { URL: 'https://github.com/x/y', ReferenceName: 'refs/heads/dev', ConfigFilePath: 'docker-compose.yaml' } },
    { Id: 9, Name: 'ext', EndpointId: 3, Env: [], GitConfig: null },
  ],
  deleteStack: async (_s: string, id: number, ep: number) => { calls.push(`portainer delete ${id}@${ep}`); },
  portainerApiKey: async () => 'ptr_secret_key_123',
  stackFile: async () => '',
}));

const auth = { userId: 'u1', role: 'admin' } as never;
const settle = () => new Promise(r => setTimeout(r, 20));

beforeEach(() => { calls.length = 0; audits.length = 0; lastAction = null; own = []; });

describe('stacks Bosun manages that Portainer still lists', () => {
  it('are offered for detaching; stacks only Bosun has, and unmanaged ones, are not', async () => {
    const { listCandidates } = await import('./import');
    const r = await listCandidates('s1');
    expect(r.detachable.map(d => d.name)).toEqual(['app', 'bosun']);
    expect(r.candidates.map(c => c.name)).toEqual(['ext']);
    expect(r.detachable.find(d => d.name === 'bosun')?.portainer.git?.branch).toBe('dev');
  });

  it('this Bosun\'s own stack is detached through the self-import record (the restarted process reports)', async () => {
    own = ['bbb222'];
    const { listCandidates, startDetach } = await import('./import');
    const d = (await listCandidates('s1')).detachable.find(x => x.name === 'bosun')!;
    expect(d).toMatchObject({ own: true, detachable: true });
    await startDetach(auth, 's1', 'bosun');
    await settle();
    expect(calls).toEqual(['self-import bosun detach=true', 'advance']);
  });

  it('detaching starts the waiter before Portainer deletes the stack, then reports in the bell', async () => {
    const { startDetach } = await import('./import');
    await startDetach(auth, 's1', 'app');
    await settle();
    expect(calls[0]).toBe('stack_guard_up app');
    expect(calls[1]).toBe('portainer delete 7@3');
    expect(calls[2]).toMatch(/^notify Detached app from Portainer: .*started again/);
  });

  it('a stack Portainer does not list, or Bosun does not manage, cannot be detached', async () => {
    const { startDetach } = await import('./import');
    await expect(startDetach(auth, 's1', 'solo')).rejects.toThrow(/does not manage a stack of that name/);
    await expect(startDetach(auth, 's1', 'ext')).rejects.toThrow(/does not manage a stack of that name/);
    expect(calls).toEqual([]);
  });
});

describe('detaching this node\'s own stack', () => {
  const ownStack = { id: 8, endpointId: 3 };

  it('lets the waiter on the host remove it from Portainer; Bosun does not make the DELETE', async () => {
    const { detachStack, DETACH_PENDING } = await import('./import');
    const outcome = await detachStack(auth, 's1', loaded as never, 'bosun', ownStack, true, undefined, true);
    expect(outcome).toBe(DETACH_PENDING);
    expect(calls).toEqual(['stack_detach_up bosun']);
    expect(calls).not.toContain('portainer delete 8@3');
    expect(lastAction).toMatchObject({
      id: 'stack_detach_up',
      params: { name: 'bosun', url: 'https://portainer.example:9443', id: '8', endpoint: '3', insecure: true },
    });
  });

  it('passes the Portainer API key as a script secret, never as a parameter or in the audit log', async () => {
    const { detachStack } = await import('./import');
    await detachStack(auth, 's1', loaded as never, 'bosun', ownStack, true, undefined, true);
    expect(lastAction?.secrets).toEqual({ portainer_api_key: 'ptr_secret_key_123' });
    expect(JSON.stringify(lastAction?.params)).not.toContain('ptr_secret_key_123');
    expect(JSON.stringify(lastAction?.params)).not.toContain('X-API-Key');
    expect(audits.join('\n')).not.toContain('ptr_secret_key_123');
  });

  it('keeps the old guard + delete path for a package that has no detach_up action', async () => {
    const { detachStack } = await import('./import');
    const older = { spec: { ...loaded.spec, actions: [{ id: 'stack_guard_up' }] } };
    const outcome = await detachStack(auth, 's1', older as never, 'bosun', ownStack, true, undefined, true);
    expect(outcome).toMatch(/started again from Bosun's copy/);
    expect(calls).toEqual(['stack_guard_up bosun', 'portainer delete 8@3']);
  });

  it('a stack that is not this node\'s own still uses guard_up, then the DELETE from Bosun', async () => {
    const { detachStack } = await import('./import');
    const outcome = await detachStack(auth, 's1', loaded as never, 'app', { id: 7, endpointId: 3 }, true);
    expect(outcome).toMatch(/started again from Bosun's copy/);
    expect(calls).toEqual(['stack_guard_up app', 'portainer delete 7@3']);
  });
});
