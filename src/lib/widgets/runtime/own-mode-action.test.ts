import { describe, it, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
  jobs: [] as Record<string, unknown>[],
  audits: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/widgets/jobs/runtime', () => ({
  startJob: async (input: Record<string, unknown>) => { state.jobs.push(input); return { job: { id: 'job1', status: 'queued' } }; },
}));
vi.mock('@/lib/widgets/jobs/store', () => ({
  getJob: async () => null,
  getOriginEnc: async () => null,
  redactParams: (p: unknown) => p,
}));
vi.mock('@/lib/widgets/jobs/origin', () => ({
  decryptOrigin: () => null, editorFieldsOf: () => [], encryptOrigin: () => null, maskValues: () => ({ values: {}, secrets: [] }),
  resolveTokens: (v: unknown) => v, sanitizeOrigin: () => null,
}));
vi.mock('@/lib/db/rqlite-client', () => ({ rqlite: { execute: async () => undefined } }));
vi.mock('@/lib/audit/logger', () => ({
  logAudit: async (e: Record<string, unknown>) => { state.audits.push(e); },
  AuditActions: { WIDGET_ACTION: 'widget.action' },
}));
vi.mock('@/lib/widgets/runtime/invalidate', () => ({ invalidateActionDatasets: async () => undefined, invalidateServerPackageData: async () => undefined }));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadInstance: async () => ({ id: 'inst1' }),
  prepareScriptAction: async () => ({ scriptId: 'container_create', args: {}, credentials: {} }),
  runScript: async () => ({ stdout: 'DONE created web', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { done: 'created web', error: null, lines: [], steps: [], progress: [] } }),
  runAction: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, success: true }),
  runRegistryAction: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, success: true }),
}));
vi.mock('@/lib/secrets/store', () => ({ resolveSecretRef: () => null, SecretError: class extends Error {} }));

import { runWidgetAction } from './run-action';
import { resolveActionAccess } from './own-mode';

const action = {
  id: 'create', label: 'Create', permission: 'docker.manage', kind: 'script', script: 'container_create', job: true,
  params: {}, timeoutSec: 30, result: 'toast', after: 'none', stamp: true, own: { permission: 'docker.own' },
} as never;
const loaded = {
  type: 'docker_containers', packageId: 'docker',
  spec: { scripts: { container_create: { params: {} } }, actions: [action], data: null },
} as never;
const body = { params: { name: 'web', principal: 'attacker', owner: 'attacker' }, instance_id: 'inst1' } as never;
const auth = { userId: 'apikey:key-1', authType: 'api_key', role: 'operator', username: 'bot' } as never;

describe('the REST route and the MCP tool share one own-mode decision', () => {
  const check = async (permission: string) => (permission === 'docker.own' ? null : { denied: permission });
  it('runs an enabled stack action in own mode for a docker.own caller, and refuses one it does not enable', async () => {
    expect(await resolveActionAccess({ permission: 'docker.manage', own: { permission: 'docker.own' } }, check)).toEqual({ ok: true, ownMode: true });
    expect(await resolveActionAccess({ permission: 'docker.manage' }, check)).toMatchObject({ ok: false });
    expect(await resolveActionAccess({ permission: 'docker.privileged' }, check)).toMatchObject({ ok: false });
  });
});

describe('own mode reads the caller from auth, never from params', () => {
  beforeEach(() => { state.jobs.length = 0; state.audits.length = 0; });

  it('passes the authenticated principal id and the instance to the script', async () => {
    await runWidgetAction(auth, 'srv1', loaded, action, body, { ownMode: true });
    expect(state.jobs).toHaveLength(1);
    expect(state.jobs[0].extraEnv).toEqual({
      BOSUN_PRINCIPAL_ID: 'apikey:key-1', BOSUN_PRINCIPAL_NAME: 'bot', BOSUN_OWN_INSTANCE: 'inst1', BOSUN_OWN_PRINCIPAL: 'apikey:key-1',
    });
  });

  it('stamps without own mode, and never sets the own guard', async () => {
    await runWidgetAction(auth, 'srv1', loaded, action, body, {});
    expect(state.jobs[0].extraEnv).toEqual({ BOSUN_PRINCIPAL_ID: 'apikey:key-1', BOSUN_PRINCIPAL_NAME: 'bot', BOSUN_OWN_INSTANCE: 'inst1' });
  });

  it('writes own_mode into the audit entry only for an own-mode run', async () => {
    await runWidgetAction(auth, 'srv1', loaded, action, body, { ownMode: true });
    expect(JSON.parse(String(state.audits[0].details))).toMatchObject({ widget: 'docker_containers', action: 'create', own_mode: true });
    state.audits.length = 0;
    await runWidgetAction(auth, 'srv1', loaded, action, body, {});
    expect(JSON.parse(String(state.audits[0].details)).own_mode).toBeUndefined();
  });
});
