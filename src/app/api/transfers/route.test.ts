import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  auth: { userId: 'user-1', username: 'user', role: 'operator' as 'operator' | 'admin' },
  permissionDenied: null as null | { resource: string; serverId?: string },
  permissionCalls: [] as string[],
  startCalls: [] as string[],
  records: [] as Array<Record<string, unknown>>,
  active: 0,
  cancelResult: { ok: true } as { ok: boolean; reason?: string },
  deleteResult: { deleted: ['a.txt'], skipped: [], failed: [], sourceKept: false },
  deleteCalls: [] as Array<Record<string, unknown>>,
  deleteError: null as null | { message: string; status: number; code: string },
  loadWidget: true,
  serverMissing: false,
  lastList: null as unknown,
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireAuth: async () => h.auth,
  clientIp: () => '127.0.0.1',
}));
vi.mock('@/lib/permissions/authorize', () => ({
  requirePermission: async (_auth: unknown, resource: string, serverId: string) => {
    h.permissionCalls.push(`${resource}:${serverId}`);
    if (h.permissionDenied && h.permissionDenied.resource === resource && (!h.permissionDenied.serverId || h.permissionDenied.serverId === serverId)) {
      return new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    return null;
  },
}));
vi.mock('@/lib/utils/rate-limiter', () => ({ consumeActionRateLimit: () => ({ allowed: true }) }));
vi.mock('@/lib/widgets/runtime/execute', () => {
  class RuntimeError extends Error {
    status: number;
    code: string;
    constructor(message: string, status: number, code: string) { super(message); this.status = status; this.code = code; }
  }
  return {
    loadServer: async (id: string) => {
      if (h.serverMissing) throw new RuntimeError('Server not found', 404, 'NOT_FOUND');
      return { id, platform: 'linux' };
    },
    loadWidgetSpec: async () => (h.loadWidget ? { type: 'files', packageId: 'files', spec: {} } : null),
    RuntimeError,
  };
});
vi.mock('@/lib/transfer/limits', () => ({
  loadTransferLimits: async () => ({ maxBytes: 1e9, maxFiles: 1000, maxFileBytes: 1e9, maxConcurrent: 3, streams: 2, windowsMaxPath: 260, posixMaxPath: 4096 }),
}));
vi.mock('@/lib/transfer/runner', () => ({
  startTransfer: (id: string) => { h.startCalls.push(id); },
  cancelTransfer: async () => h.cancelResult,
  deleteTransferSource: async (_id: string, opts: Record<string, unknown>) => {
    h.deleteCalls.push(opts);
    if (h.deleteError) {
      const { DeleteSourceError } = await import('@/lib/transfer/runner');
      throw new DeleteSourceError(h.deleteError.message, h.deleteError.status, h.deleteError.code);
    }
    return h.deleteResult;
  },
  DeleteSourceError: class DeleteSourceError extends Error {
    status: number;
    code: string;
    constructor(message: string, status: number, code: string) { super(message); this.status = status; this.code = code; }
  },
}));
vi.mock('@/lib/transfer/store', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/transfer/store')>();
  return {
    ...actual,
    transferStore: {
      get: async (id: string) => h.records.find(record => record.id === id) ?? null,
      list: async (opts: unknown) => { h.lastList = opts; return h.records; },
      activeCount: async () => h.active,
      create: async (input: Record<string, unknown>) => {
        const record = {
          id: 'transfer-new', ownerUserId: 'user-1', from: input.from, to: input.to, mode: input.mode,
          conflict: input.conflict, preserveMtime: input.preserveMtime, status: 'queued', phase: 'queued', node: 'node',
          filesTotal: 0, filesDone: 0, bytesTotal: 0, bytesDone: 0, currentItem: null, message: null,
          result: null, manifest: null, cancelRequested: false, createdAt: 1, updatedAt: 1, finishedAt: null,
        };
        h.records.push(record);
        return record;
      },
    },
  };
});

import { GET as listGET, POST as createPOST } from './route';
import { GET as getGET } from './[id]/route';
import { POST as cancelPOST } from './[id]/cancel/route';
import { POST as deleteSourcePOST } from './[id]/delete-source/route';

function body(overrides: Record<string, unknown> = {}) {
  return {
    from: { serverId: 's1', path: '/data/a.txt' },
    to: { serverId: 's2', dir: '/dest' },
    mode: 'copy',
    conflict: 'skip',
    ...overrides,
  };
}

function post(url: string, payload: unknown): NextRequest {
  return new NextRequest(url, { method: 'POST', body: JSON.stringify(payload), headers: { 'content-type': 'application/json' } });
}

const idParams = { params: Promise.resolve({ id: 'transfer-1' }) };

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: 'transfer-1', ownerUserId: 'user-1', from: { serverId: 's1', path: '/data/a.txt' },
    to: { serverId: 's2', dir: '/dest' }, mode: 'copy', conflict: 'skip', preserveMtime: true,
    status: 'done', phase: 'done', node: 'node', filesTotal: 1, filesDone: 1, bytesTotal: 1, bytesDone: 1,
    currentItem: null, message: 'Copied', result: { verified: true, copied: 1, moved: 0, deleted: [], verifiedRels: ['a.txt'], skipped: [], failed: [], sourceKept: true },
    manifest: null, cancelRequested: false, createdAt: 1, updatedAt: 1, finishedAt: 1, ...overrides,
  };
}

beforeEach(() => {
  h.auth = { userId: 'user-1', username: 'user', role: 'operator' };
  h.permissionDenied = null;
  h.permissionCalls = [];
  h.startCalls = [];
  h.records = [];
  h.active = 0;
  h.cancelResult = { ok: true };
  h.deleteResult = { deleted: ['a.txt'], skipped: [], failed: [], sourceKept: false };
  h.deleteCalls = [];
  h.deleteError = null;
  h.loadWidget = true;
  h.serverMissing = false;
  h.lastList = null;
});

describe('POST /api/transfers', () => {
  it('rejects the same server before anything else', async () => {
    const response = await createPOST(post('http://localhost/api/transfers', body({ to: { serverId: 's1', dir: '/dest' } })));
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('SAME_SERVER');
    expect(h.permissionCalls).toEqual([]);
  });

  it('refuses when the source read permission is denied and starts nothing', async () => {
    h.permissionDenied = { resource: 'files.read', serverId: 's1' };
    const response = await createPOST(post('http://localhost/api/transfers', body()));
    expect(response.status).toBe(403);
    expect(h.startCalls).toEqual([]);
    expect(h.records).toEqual([]);
  });

  it('refuses when the destination write permission is denied', async () => {
    h.permissionDenied = { resource: 'files.write', serverId: 's2' };
    const response = await createPOST(post('http://localhost/api/transfers', body()));
    expect(response.status).toBe(403);
    expect(h.startCalls).toEqual([]);
  });

  it('requires files.delete on the source for a move', async () => {
    h.permissionDenied = { resource: 'files.delete', serverId: 's1' };
    const response = await createPOST(post('http://localhost/api/transfers', body({ mode: 'move' })));
    expect(response.status).toBe(403);
    expect(h.permissionCalls).toContain('files.delete:s1');
    expect(h.startCalls).toEqual([]);
  });

  it('refuses over the concurrency limit', async () => {
    h.active = 3;
    const response = await createPOST(post('http://localhost/api/transfers', body()));
    expect(response.status).toBe(429);
    expect((await response.json()).error.code).toBe('TRANSFER_LIMIT');
    expect(h.startCalls).toEqual([]);
  });

  it('starts a background job and answers 202 with its id', async () => {
    const response = await createPOST(post('http://localhost/api/transfers', body()));
    expect(response.status).toBe(202);
    expect((await response.json()).data.id).toBe('transfer-new');
    expect(h.startCalls).toEqual(['transfer-new']);
    expect(h.permissionCalls).toEqual(['files.read:s1', 'files.write:s2']);
  });

  it('validates the mode and conflict', async () => {
    expect((await createPOST(post('http://localhost/api/transfers', body({ mode: 'teleport' })))).status).toBe(400);
    expect((await createPOST(post('http://localhost/api/transfers', body({ conflict: 'merge' })))).status).toBe(400);
  });

  it('refuses when the File Manager package is missing', async () => {
    h.loadWidget = false;
    const response = await createPOST(post('http://localhost/api/transfers', body()));
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe('FILES_PACKAGE_MISSING');
  });
});

describe('GET /api/transfers', () => {
  it('shows a non-admin only their own transfers', async () => {
    h.records = [record()];
    const response = await listGET(new NextRequest('http://localhost/api/transfers'));
    expect(response.status).toBe(200);
    expect((await response.json()).data.transfers).toHaveLength(1);
    expect(h.lastList).toMatchObject({ ownerUserId: 'user-1' });
  });

  it('does not let a non-admin list another user', async () => {
    const response = await listGET(new NextRequest('http://localhost/api/transfers?userId=other'));
    expect(response.status).toBe(403);
  });

  it('lets an admin list all transfers', async () => {
    h.auth = { userId: 'admin', username: 'admin', role: 'admin' };
    h.records = [record()];
    const response = await listGET(new NextRequest('http://localhost/api/transfers?userId=all'));
    expect(response.status).toBe(200);
    expect(h.lastList).toMatchObject({ ownerUserId: null });
  });
});

describe('GET /api/transfers/:id', () => {
  it('hides another user\'s transfer', async () => {
    h.records = [record({ ownerUserId: 'other' })];
    const response = await getGET(new NextRequest('http://localhost/api/transfers/transfer-1'), idParams);
    expect(response.status).toBe(404);
  });

  it('returns the owner\'s transfer', async () => {
    h.records = [record()];
    const response = await getGET(new NextRequest('http://localhost/api/transfers/transfer-1'), idParams);
    expect(response.status).toBe(200);
    expect((await response.json()).data.transfer.id).toBe('transfer-1');
  });
});

describe('POST /api/transfers/:id/cancel', () => {
  it('refuses cancellation once the delete step started', async () => {
    h.records = [record({ status: 'deleting' })];
    const response = await cancelPOST(post('http://localhost/api/transfers/transfer-1/cancel', {}), idParams);
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe('TOO_LATE');
  });

  it('requests cancellation of a running transfer', async () => {
    h.records = [record({ status: 'running' })];
    const response = await cancelPOST(post('http://localhost/api/transfers/transfer-1/cancel', {}), idParams);
    expect(response.status).toBe(200);
  });
});

describe('POST /api/transfers/:id/delete-source', () => {
  it('requires confirm and a scope', async () => {
    h.records = [record()];
    const response = await deleteSourcePOST(post('http://localhost/api/transfers/transfer-1/delete-source', { scope: 'verified' }), idParams);
    expect(response.status).toBe(400);
  });

  it('refuses the removed all scope for every job', async () => {
    h.records = [record({ status: 'failed', result: { verified: false, copied: 1, failed: [{ rel: 'a.txt', reason: 'hash' }], verifiedRels: [] } })];
    const response = await deleteSourcePOST(post('http://localhost/api/transfers/transfer-1/delete-source', { confirm: true, scope: 'all' }), idParams);
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('SCOPE_ALL_REFUSED');
  });

  it('refuses the all scope when the copy verified', async () => {
    h.records = [record()];
    const response = await deleteSourcePOST(post('http://localhost/api/transfers/transfer-1/delete-source', { confirm: true, scope: 'all', acknowledge: 'unverified' }), idParams);
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('SCOPE_ALL_REFUSED');
  });


  it('allows a verified delete for a cancelled move but refuses the all scope there', async () => {
    h.records = [record({ status: 'cancelled', result: { verified: false, copied: 1, moved: 0, verifiedRels: ['a.txt'], failed: [{ rel: 'b.txt', reason: 'cancelled', stage: 'copy' }] } })];
    const verified = await deleteSourcePOST(post('http://localhost/api/transfers/transfer-1/delete-source', { confirm: true, scope: 'verified' }), idParams);
    expect(verified.status).toBe(200);
    const all = await deleteSourcePOST(post('http://localhost/api/transfers/transfer-1/delete-source', { confirm: true, scope: 'all', acknowledge: 'unverified' }), idParams);
    expect(all.status).toBe(400);
    expect((await all.json()).error.code).toBe('SCOPE_ALL_REFUSED');
  });

  it('deletes verified items and checks files.delete on the source', async () => {
    h.records = [record()];
    const response = await deleteSourcePOST(post('http://localhost/api/transfers/transfer-1/delete-source', { confirm: true, scope: 'verified' }), idParams);
    expect(response.status).toBe(200);
    expect(h.permissionCalls).toContain('files.delete:s1');
  });
});

describe('POST /api/transfers/:id/delete-source as the admin account', () => {
  const body = (overrides: Record<string, unknown> = {}) => ({ confirm: true, scope: 'verified', account: 'service', ...overrides });
  const url = 'http://localhost/api/transfers/transfer-1/delete-source';

  it('needs files.admin on the SOURCE server as well as files.delete, and deletes nothing without it', async () => {
    h.records = [record()];
    h.permissionDenied = { resource: 'files.admin', serverId: 's1' };
    const response = await deleteSourcePOST(post(url, body()), idParams);
    expect(response.status).toBe(403);
    expect(h.permissionCalls).toEqual(['files.delete:s1', 'files.admin:s1']);
    expect(h.deleteCalls).toEqual([]);
  });

  it('refuses the all scope with the admin account before any permission is used', async () => {
    h.records = [record({ status: 'failed', result: { verified: false, copied: 1, failed: [{ rel: 'a.txt', reason: 'hash' }], verifiedRels: [] } })];
    const response = await deleteSourcePOST(post(url, body({ scope: 'all', acknowledge: 'unverified' })), idParams);
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('SCOPE_ALL_REFUSED');
    expect(h.deleteCalls).toEqual([]);
  });

  it('validates the account enum', async () => {
    h.records = [record()];
    const response = await deleteSourcePOST(post(url, body({ account: 'root' })), idParams);
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain('account must be');
    expect(h.deleteCalls).toEqual([]);
  });

  it('passes the account to the runner with the verified scope after both permissions', async () => {
    h.records = [record()];
    const response = await deleteSourcePOST(post(url, body()), idParams);
    expect(response.status).toBe(200);
    expect(h.permissionCalls).toEqual(['files.delete:s1', 'files.admin:s1']);
    expect(h.deleteCalls).toEqual([expect.objectContaining({ scope: 'verified', account: 'service' })]);
  });

  it('keeps the widget account when the request does not name one, and does not ask for files.admin', async () => {
    h.records = [record()];
    const response = await deleteSourcePOST(post(url, { confirm: true, scope: 'verified' }), idParams);
    expect(response.status).toBe(200);
    expect(h.permissionCalls).toEqual(['files.delete:s1']);
    expect(h.deleteCalls).toEqual([expect.objectContaining({ scope: 'verified', account: 'widget' })]);
  });
});
