import { describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
import { permissionRequestBody } from '@/lib/permissions/authorize';
import type { WidgetSpec } from '@/lib/widgets/runtime/spec';
import { buildWidgetTools } from './tools';
import { callWidgetAction, confirmProblem, type WidgetDeps } from './actions';
import { sampleSource } from '../../../test/mcp-fixtures';

const loaded = { type: 'sample_widget', packageId: 'sample', spec: sampleSource.spec, network: [], credentials: [] };
const ctx = { auth: { userId: 'u1', username: 'uma', role: 'user' }, ip: '127.0.0.1' };
const restart = buildWidgetTools([sampleSource], () => true).find(t => t.actionId === 'restart')!;

function deps(overrides: Partial<WidgetDeps> = {}): WidgetDeps {
  return {
    loadWidgetSpec: async () => loaded,
    serverVisible: async () => true,
    requirePermission: async () => null,
    viewFilter: async () => 'all',
    loadDataset: async () => ({ data: [], collectedAt: 'now' }),
    filterRows: data => data,
    sealForViewer: data => data,
    auditReveal: async () => undefined,
    resolveTarget: async () => ({ kind: 'container', name: 'web' }),
    runWidgetAction: vi.fn(async () => NextResponse.json({ data: { success: true, message: 'done' } })),
    openTerminalAction: vi.fn(async () => NextResponse.json({ data: { token: 't' } })),
    consumeActionRateLimit: () => ({ allowed: true }),
    ...overrides,
  };
}

describe('MCP widget actions', () => {
  it('refuses a destructive action without confirm: true', async () => {
    const d = deps();
    const result = await callWidgetAction(ctx, restart, { server_id: 's1', name: 'web', force: true }, d);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Confirmation required: Restart it?');
    expect(d.runWidgetAction).not.toHaveBeenCalled();
  });

  it('runs the action when confirm: true is present', async () => {
    const d = deps();
    const result = await callWidgetAction(ctx, restart, { server_id: 's1', name: 'web', force: true, confirm: true }, d);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('done');
    expect(d.runWidgetAction).toHaveBeenCalledOnce();
  });

  it('fills confirmation templates from the arguments instead of showing {name}', async () => {
    const spec = JSON.parse(JSON.stringify(sampleSource.spec)) as WidgetSpec;
    const restartAction = spec.actions.find(a => a.id === 'restart')!;
    restartAction.confirm = { title: 'Restart stack {name}?', text: 'The stack {name} is stopped and started again.', destructive: true };
    const source = { ...sampleSource, spec };
    const tool = buildWidgetTools([source], () => true).find(t => t.actionId === 'restart')!;
    const d = deps({ loadWidgetSpec: async () => ({ ...loaded, spec }) });

    const result = await callWidgetAction(ctx, tool, { server_id: 's1', name: 'web', force: true }, d);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'Confirmation required: Restart stack web? — The stack web is stopped and started again. (send confirm: true)',
    );
    expect(result.content[0].text).not.toContain('{name}');
    expect(d.runWidgetAction).not.toHaveBeenCalled();
  });

  it('leaves a confirmation without template fields as it is', () => {
    expect(confirmProblem({ confirm: { title: 'Restart it?', destructive: false } }, undefined, { name: 'web' }))
      .toBe('Confirmation required: Restart it? (send confirm: true)');
    expect(confirmProblem({ confirm: { title: 'Restart {name}?', destructive: false } }, true, { name: 'web' })).toBeNull();
  });

  it('returns a structured access-request error when permission is refused', async () => {
    const denied = NextResponse.json(
      {
        data: null,
        error: {
          message: 'Not permitted: requires the "Manage the sample" permission for the container "web"',
          code: 'FORBIDDEN',
          permission: 'sample.manage',
          resource: { kind: 'container', name: 'web' },
          request: permissionRequestBody('sample.manage', { kind: 'container', name: 'web' }, 's1'),
        },
      },
      { status: 403 },
    );
    const d = deps({ requirePermission: async () => denied });
    const result = await callWidgetAction(ctx, restart, { server_id: 's1', name: 'web', force: true, confirm: true }, d);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Not permitted');
    expect(result.content[0].text).toContain('You do not hold "Manage the sample" (sample.manage).');
    expect(result.content[0].text).toContain('POST /api/access-requests');
    expect(result.content[0].text).toContain('"permission":"sample.manage"');
    expect(result.content[0].text).toContain('"server_id":"s1"');
    expect(result.content[0].text).toContain('access_request_wait');
    expect(result.structuredContent).toMatchObject({
      permission: 'sample.manage',
      permission_label: 'Manage the sample',
      server_id: 's1',
      access_request: { kind: 'grant', permission: 'sample.manage', server_id: 's1' },
      one_time_request: { kind: 'one_time', server_id: 's1', widget_type: 'sample_widget', action_id: 'restart' },
    });
    expect(d.runWidgetAction).not.toHaveBeenCalled();
  });

  it('omits a resource limit that access_request cannot accept', () => {
    expect(permissionRequestBody('vm.control', { kind: 'vm', name: '9f4c' }, 's1').body).toEqual({
      kind: 'grant', permission: 'vm.control', server_id: 's1', reason: '<why>',
    });
    expect(permissionRequestBody('sample.manage', { kind: 'container', name: 'web' }, 's1').body).toMatchObject({
      resource: { kind: 'container', name: 'web' },
    });
  });

  it('suggests a server-wide grant for a vm target, which access_request cannot limit', async () => {
    const spec = JSON.parse(JSON.stringify(sampleSource.spec)) as WidgetSpec;
    const restartAction = spec.actions.find(a => a.id === 'restart')!;
    restartAction.target = { kind: 'vm', param: 'name' };
    const source = { ...sampleSource, spec };
    const tool = buildWidgetTools([source], () => true).find(t => t.actionId === 'restart')!;
    const denied = NextResponse.json(
      {
        data: null,
        error: {
          message: 'Not permitted: requires the "Manage the sample" permission for the vm "9f4c"',
          code: 'FORBIDDEN',
          permission: 'sample.manage',
          resource: { kind: 'vm', name: '9f4c' },
          request: {
            endpoint: 'POST /api/access-requests',
            body: { kind: 'grant', permission: 'sample.manage', server_id: 's1', resource: { kind: 'vm', name: '9f4c' }, reason: '<why>' },
          },
        },
      },
      { status: 403 },
    );
    const d = deps({
      loadWidgetSpec: async () => ({ ...loaded, spec }),
      resolveTarget: async () => ({ kind: 'vm', name: '9f4c' }),
      requirePermission: async () => denied,
    });
    const result = await callWidgetAction(ctx, tool, { server_id: 's1', name: 'web', force: true, confirm: true }, d);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('"permission":"sample.manage"');
    expect(result.content[0].text).not.toContain('"kind":"vm"');
    expect(result.structuredContent).toMatchObject({
      access_request: { kind: 'grant', permission: 'sample.manage', server_id: 's1' },
      one_time_request: { kind: 'one_time', server_id: 's1', widget_type: 'sample_widget', action_id: 'restart' },
    });
    expect((result.structuredContent?.access_request as Record<string, unknown>).resource).toBeUndefined();
    expect(JSON.stringify(result.structuredContent)).not.toContain('"kind":"vm"');
    expect(d.runWidgetAction).not.toHaveBeenCalled();
  });

  it('keeps a hidden server a 404 through a tool that is now always listed', async () => {
    const listed = buildWidgetTools([sampleSource], () => ({ held: false, denied: false }))
      .find(t => t.actionId === 'status')!;
    const d = deps({ serverVisible: async () => false });
    const result = await callWidgetAction(ctx, listed, { server_id: 'hidden' }, d);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Server not found: hidden');
    expect(d.runWidgetAction).not.toHaveBeenCalled();
  });
});

describe('MCP widget actions and the busy guard', () => {
  it('returns the refusal as an error naming the code, and never sets the override', async () => {
    const runWidgetAction = vi.fn<(...args: unknown[]) => Promise<NextResponse>>().mockResolvedValue(NextResponse.json(
      { error: { message: 'Parity check is busy: 62% done.', code: 'HOST_BUSY' } }, { status: 409 }));
    const d = deps({ runWidgetAction });
    const result = await callWidgetAction(ctx, restart, { server_id: 's1', name: 'web', force: true, confirm: true }, d);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Parity check is busy: 62% done. (HOST_BUSY)');
    // No MCP call can ask for an override: the option is never passed, so the guard always decides.
    expect(runWidgetAction.mock.calls[0][5]).toEqual({ ip: '127.0.0.1', ownMode: false });
  });

  it('names an unknown answer too, so an agent does not retry it as transient', async () => {
    const runWidgetAction = vi.fn<(...args: unknown[]) => Promise<NextResponse>>().mockResolvedValue(NextResponse.json(
      { error: { message: 'Parity check could not tell whether the host is busy: the check timed out', code: 'HOST_BUSY_UNKNOWN' } }, { status: 409 }));
    const result = await callWidgetAction(ctx, restart, { server_id: 's1', name: 'web', force: true, confirm: true }, deps({ runWidgetAction }));
    expect(result.content[0].text).toMatch(/could not tell whether the host is busy.*\(HOST_BUSY_UNKNOWN\)$/);
  });

  it('drops override_busy and override_text from the arguments, so they never become parameters', async () => {
    const runWidgetAction = vi.fn<(...args: unknown[]) => Promise<NextResponse>>()
      .mockResolvedValue(NextResponse.json({ data: { success: true, message: 'done' } }));
    await callWidgetAction(ctx, restart, { server_id: 's1', name: 'web', force: true, confirm: true, override_busy: true, override_text: 'tower' }, deps({ runWidgetAction }));
    const body = runWidgetAction.mock.calls[0][4] as { params: Record<string, unknown>; override_busy?: unknown };
    expect(body.params).toEqual({ name: 'web', force: true });
    expect(body.override_busy).toBeUndefined();
  });
});
