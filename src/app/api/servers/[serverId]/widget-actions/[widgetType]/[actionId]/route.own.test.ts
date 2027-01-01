import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextResponse } from 'next/server';

const state = vi.hoisted(() => ({
  granted: new Set<string>(),
  runs: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => ({ userId: 'apikey:key-1', authType: 'api_key', role: 'operator', username: 'bot' }),
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/permissions/authorize', () => ({
  hasPermission: async (_auth: unknown, permission: string) => state.granted.has(permission),
  requirePermission: async (_auth: unknown, permission: string) => (
    state.granted.has(permission) ? null : NextResponse.json({ error: { message: `Missing permission ${permission}` } }, { status: 403 })
  ),
}));
vi.mock('@/lib/utils/rate-limiter', () => ({ consumeActionRateLimit: () => ({ allowed: true }) }));
vi.mock('@/lib/widgets/runtime/boot-access', () => ({ isBootAction: () => false }));
vi.mock('@/lib/widgets/package-api-level', () => ({ widgetTypeApiProblem: async () => null }));
vi.mock('@/lib/widgets/runtime/terminal-action', () => ({ openTerminalAction: async () => null }));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({
  resolveTarget: async (_serverId: string, target: { kind: string }, name: string) => ({ kind: target.kind, name }),
  TargetError: class extends Error {},
}));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  RuntimeError: class extends Error {},
  loadWidgetSpec: async () => ({
    type: 'docker_containers', packageId: 'docker',
    spec: {
      scripts: { control: { params: { name: { type: 'string' }, op: { type: 'string' } } } },
      actions: [{
        id: 'start', label: 'Start', permission: 'docker.containers.control', own: { permission: 'docker.own' },
        target: { kind: 'container', param: 'name' }, kind: 'script', script: 'control', params: {}, timeoutSec: 30,
      }],
    },
  }),
}));
vi.mock('@/lib/widgets/runtime/run-action', () => ({
  runWidgetAction: async (_auth: unknown, _serverId: string, _loaded: unknown, _action: unknown, _body: unknown, opts: Record<string, unknown>) => {
    state.runs.push(opts);
    return NextResponse.json({ ok: true });
  },
}));
vi.mock('@/lib/audit/logger', () => ({ logAudit: async () => undefined, AuditActions: { WIDGET_ACTION: 'widget.action' } }));

import { POST } from './route';

const request = () => new Request('http://localhost/api', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ params: { name: 'web', op: 'start' }, confirm: true }),
}) as never;
const params = Promise.resolve({ serverId: 'srv1', widgetType: 'docker_containers', actionId: 'start' });

describe('widget action route and own mode', () => {
  beforeEach(() => { state.granted = new Set(); state.runs = []; });

  it('answers 403 when the caller holds neither the action permission nor the own permission', async () => {
    const res = await POST(request(), { params });
    expect(res!.status).toBe(403);
    expect(state.runs).toEqual([]);
  });

  it('runs the action in own mode when only the own permission is granted', async () => {
    state.granted = new Set(['docker.own']);
    const res = await POST(request(), { params });
    expect(res!.status).toBe(200);
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0].ownMode).toBe(true);
  });

  it('runs the action unchanged when the full permission is granted', async () => {
    state.granted = new Set(['docker.containers.control']);
    const res = await POST(request(), { params });
    expect(res!.status).toBe(200);
    expect(state.runs[0].ownMode).toBe(false);
  });
});

describe('widget action route and the busy guard', () => {
  beforeEach(() => { state.granted = new Set(['docker.containers.control']); state.runs = []; });

  it('tells the runtime that the override fields came from the REST API, and leaves the caller check to the guard', async () => {
    const res = await POST(request(), { params });
    expect(res!.status).toBe(200);
    // The guard itself refuses an API key (this caller), an operator or a missing permission; MCP, schedules and access
    // requests never set this flag at all.
    expect(state.runs[0].allowOverride).toBe(true);
  });
});
