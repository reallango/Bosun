import { EventEmitter } from 'events';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  exitCode: 17,
  stdout: '{"error":"exists"}\n',
  auto: false,
  session: null as unknown,
  lastParams: {} as Record<string, string>,
}));

vi.mock('@/lib/auth/middleware', () => ({ requireAuth: async () => ({ userId: 'u1', username: 'u', role: 'operator' }), clientIp: () => '127.0.0.1' }));
vi.mock('@/lib/permissions/authorize', () => ({ requirePermission: async () => null }));
vi.mock('@/lib/utils/rate-limiter', () => ({ consumeActionRateLimit: () => ({ allowed: true }) }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: async () => undefined, AuditActions: { WIDGET_STREAM: 'widget_stream' } }));
vi.mock('@/lib/widgets/package-api-level', () => ({ widgetTypeApiProblem: async () => null }));
vi.mock('@/lib/widgets/runtime/execute', () => ({
  loadWidgetSpec: async () => ({
    type: 'files', packageId: 'files',
    spec: {
      version: 2,
      actions: [{
        id: 'upload', kind: 'upload', permission: 'files.write', as: 'shell', command: '', timeoutSec: 60,
        params: { expected_bytes: { type: 'string' } }, result: 'none', after: 'none',
        stream: { script: 'upload', maxBytes: 1024, timeoutSec: 60, conflictExitCode: 17 },
      }, {
        id: 'download', kind: 'download', permission: 'files.read', as: 'shell', command: '', timeoutSec: 60,
        params: {}, result: 'none', after: 'none',
        stream: { script: 'download', maxBytes: 1024, timeoutSec: 60 },
      }, {
        id: 'preview_stream', kind: 'download', permission: 'files.read', as: 'shell', command: '', timeoutSec: 60,
        params: {}, result: 'none', after: 'none',
        stream: { script: 'download', maxBytes: 1024, timeoutSec: 60 },
      }, {
        id: 'download_archive', kind: 'download', permission: 'files.read', as: 'shell', command: '', timeoutSec: 60,
        params: {}, result: 'none', after: 'none',
        stream: { script: 'download', maxBytes: 1024, timeoutSec: 60 },
      }],
      scripts: {},
    },
  }),
  RuntimeError: class RuntimeError extends Error {},
}));
vi.mock('@/lib/widgets/runtime/resource-check', () => ({
  resolveTarget: async () => null,
  TargetError: class TargetError extends Error {},
}));
vi.mock('@/lib/widgets/runtime/stream', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/widgets/runtime/stream')>(),
  prepareStreamAction: async (_server: string, _loaded: unknown, _action: unknown, rawParams: Record<string, string>) => (h.lastParams = rawParams, {
    action: { id: 'upload', kind: 'upload', permission: 'files.write', as: 'shell', command: '', params: {}, stream: { script: 'upload', maxBytes: 1024, timeoutSec: 60, conflictExitCode: 17 } },
    scriptId: 'upload', values: {}, command: 'sh upload.sh', platform: 'linux', maxBytes: 1024, idleTimeoutMs: 60000, jobId: 'j1', name: 'upload',
  }),
}));
vi.mock('@/lib/ssh/stream', () => ({
  openStreamSession: async () => h.session,
}));

import { GET, PUT } from './route';

const params = { params: Promise.resolve({ serverId: 's1', widgetType: 'files', actionId: 'upload' }) };
const downloadParams = { params: Promise.resolve({ serverId: 's1', widgetType: 'files', actionId: 'download' }) };

function session() {
  const stream = new EventEmitter() as EventEmitter & {
    write: (b: Buffer) => boolean; end: () => void; pause: () => void; resume: () => void;
  };
  let finish!: (end: { exitCode: number; timedOut: boolean; aborted: boolean }) => void;
  const done = new Promise<{ exitCode: number; timedOut: boolean; aborted: boolean }>(resolve => { finish = resolve; });
  stream.write = () => true;
  stream.pause = () => undefined;
  stream.resume = () => undefined;
  stream.end = () => {
    if (h.stdout) stream.emit('data', Buffer.from(h.stdout));
    finish({ exitCode: h.exitCode, timedOut: false, aborted: false });
  };
  if (h.auto) setTimeout(() => { if (h.stdout) stream.emit('data', Buffer.from(h.stdout)); }, 0);
  return { stream, done, touch: () => undefined, kill: async () => undefined };
}

beforeEach(() => {
  h.exitCode = 17;
  h.stdout = '{"error":"exists"}\n';
  h.auto = false;
  h.session = session();
});

describe('widget stream upload result', () => {
  it('hands the script the declared body length, replacing what the query string claims', async () => {
    const req = new NextRequest('https://bosun.test/api/servers/s1/widget-streams/files/upload?dir=%2Ftmp&name=a&expected_bytes=1', {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '3' }, body: 'abc',
    });
    await PUT(req, params);
    expect(h.lastParams.expected_bytes).toBe('3');
  });

  it('leaves the parameter alone when the request declares no length', async () => {
    const req = new NextRequest('https://bosun.test/api/servers/s1/widget-streams/files/upload?dir=%2Ftmp&name=a', {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: 'abc',
    });
    h.lastParams = {};
    await PUT(req, params);
    expect(h.lastParams.expected_bytes).toBeUndefined();
  });

  it('maps a declared conflict exit code to 409 CONFLICT and keeps the message', async () => {
    const req = new NextRequest('https://bosun.test/api/servers/s1/widget-streams/files/upload?dir=%2Ftmp&name=a', {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: 'abc',
    });
    const res = await PUT(req, params);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { message: 'exists', code: 'CONFLICT' } });
  });

  it('maps a write-permission refusal to 403 FORBIDDEN', async () => {
    h.exitCode = 1;
    h.stdout = '{"error":"cannot write in that folder"}\n';
    const req = new NextRequest('https://bosun.test/api/servers/s1/widget-streams/files/upload?dir=%2Froot&name=a', {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: 'abc',
    });
    const res = await PUT(req, params);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { message: 'cannot write in that folder', code: 'FORBIDDEN' } });
  });

  it('maps a genuine script failure to 400 STREAM_FAILED', async () => {
    h.exitCode = 1;
    h.stdout = '{"error":"cannot save the upload"}\n';
    const req = new NextRequest('https://bosun.test/api/servers/s1/widget-streams/files/upload?dir=%2Ftmp&name=a', {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: 'abc',
    });
    const res = await PUT(req, params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { message: 'cannot save the upload', code: 'STREAM_FAILED' } });
  });
});

describe('widget stream download errors', () => {
  it('fails a missing file before sending download headers for download, preview_stream and download_archive', async () => {
    for (const actionId of ['download', 'preview_stream', 'download_archive']) {
      h.auto = true;
      h.exitCode = 1;
      h.session = session();
      h.stdout = '{"error":"/tmp/fmt/missing.txt does not exist"}\n';
      const res = await GET(
        new NextRequest(`https://bosun.test/api/servers/s1/widget-streams/files/${actionId}?path=%2Ftmp%2Fmissing.txt`),
        { params: Promise.resolve({ serverId: 's1', widgetType: 'files', actionId }) },
      );
      expect(res.status).toBe(404);
      expect(res.headers.get('content-disposition')).toBeNull();
      expect(await res.json()).toEqual({ error: { message: '/tmp/fmt/missing.txt does not exist', code: 'NOT_FOUND' } });
    }
  });

  it('fails a path outside the jail with 403 before sending download headers', async () => {
    h.auto = true;
    h.exitCode = 1;
    h.session = session();
    h.stdout = '{"error":"/tmp/outside/secret.txt is outside the allowed folder"}\n';
    const res = await GET(new NextRequest('https://bosun.test/api/servers/s1/widget-streams/files/download?path=%2Ftmp%2Foutside%2Fsecret.txt'), downloadParams);
    expect(res.status).toBe(403);
    expect(res.headers.get('content-disposition')).toBeNull();
    expect(await res.json()).toEqual({ error: { message: '/tmp/outside/secret.txt is outside the allowed folder', code: 'FORBIDDEN' } });
  });
});
