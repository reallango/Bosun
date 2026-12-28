import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  importDatabase: vi.fn(),
  revokeApiKeysWithoutCreator: vi.fn(),
  logAudit: vi.fn(),
}));

vi.mock('@/lib/auth/middleware', () => ({
  requireUserOrFullKey: async () => ({ userId: 'admin', username: 'admin', role: 'admin' }),
}));
vi.mock('@/lib/db/backup', () => ({ importDatabase: h.importDatabase }));
vi.mock('@/lib/auth/api-key-orphans', () => ({ revokeApiKeysWithoutCreator: h.revokeApiKeysWithoutCreator }));
vi.mock('@/lib/audit/logger', () => ({ logAudit: h.logAudit }));

import { POST } from './route';

function request() {
  const form = new FormData();
  form.set('file', new File([new Uint8Array([1, 2, 3])], 'backup.json', { type: 'application/json' }));
  form.set('replace', 'true');
  return new NextRequest('http://bosun.test/api/db/import', { method: 'POST', body: form });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.importDatabase.mockResolvedValue({ format: 'json' });
  h.revokeApiKeysWithoutCreator.mockResolvedValue(0);
  h.logAudit.mockResolvedValue(undefined);
});

describe('database import', () => {
  it('revokes orphan keys after a successful import', async () => {
    h.revokeApiKeysWithoutCreator.mockResolvedValue(2);

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(h.importDatabase).toHaveBeenCalledTimes(1);
    expect(h.revokeApiKeysWithoutCreator).toHaveBeenCalledTimes(1);
    expect(h.importDatabase.mock.invocationCallOrder[0])
      .toBeLessThan(h.revokeApiKeysWithoutCreator.mock.invocationCallOrder[0]);
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'database.import', status: 'success' }));
  });

  it('does not revoke after a failed import', async () => {
    h.importDatabase.mockRejectedValue(new Error('bad backup'));

    const response = await POST(request());

    expect(response.status).toBe(400);
    expect(h.revokeApiKeysWithoutCreator).not.toHaveBeenCalled();
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it('still succeeds when the revoke sweep fails', async () => {
    h.revokeApiKeysWithoutCreator.mockRejectedValue(new Error('sweep down'));

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'database.import', status: 'success' }));
  });
});
