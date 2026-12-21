import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TRANSFER_LIMITS, type TransferFileRef } from './types';

/**
 * The adapter chooses the package action by name. These tests hold the runtime still and watch which action it prepares,
 * so a retry that quietly ran `delete_verified` (the widget account) instead of `delete_verified_service` fails here
 * rather than on a live host.
 */
const h = vi.hoisted(() => ({
  prepared: [] as string[],
  scripts: [] as string[],
  withService: true,
}));

vi.mock('@/lib/widgets/runtime/execute', () => {
  const action = (id: string, as: 'shell' | 'service') => ({
    id, label: id, permission: as === 'service' ? 'files.elevated' : 'files.delete',
    kind: 'script' as const, as, command: '', params: {}, timeoutSec: 30, result: 'toast' as const, after: 'none' as const,
    variants: [{ script: id, args: {} }],
  });
  return {
    loadWidgetSpec: async () => ({
      type: 'files', packageId: 'files', network: [], credentials: [],
      spec: {
        actions: [action('delete_verified', 'shell'), ...(h.withService ? [action('delete_verified_service', 'service')] : [])],
        scripts: {}, datasets: {},
      },
    }),
    loadServer: async (id: string) => ({ id, platform: 'linux' }),
    prepareScriptAction: async (_serverId: string, _loaded: unknown, value: { id: string; variants: Array<{ script: string }> }, args: unknown) => {
      h.prepared.push(value.id);
      return { scriptId: value.variants[0].script, args };
    },
    runScript: async (_serverId: string, _loaded: unknown, scriptId: string) => {
      h.scripts.push(scriptId);
      return { stdout: '{"ok":true,"deleted":[],"skipped":[],"failed":[]}', stderr: '', exitCode: 0, timedOut: false, success: true, protocol: { error: null } };
    },
  };
});
vi.mock('./limits', () => ({ loadTransferLimits: async () => ({ ...DEFAULT_TRANSFER_LIMITS }) }));

import { createFilesTransferPort, TransferPortError } from './adapter';

const file: TransferFileRef = { rel: 'a.txt', size: 1, modified: 1000, sha256: 'a'.repeat(64) };

beforeEach(() => {
  h.prepared = [];
  h.scripts = [];
  h.withService = true;
});

describe('the verified delete chooses its package action', () => {
  it('runs delete_verified for the widget account, by default and when asked for it', async () => {
    const port = await createFilesTransferPort('source');
    await port.deleteVerified('/data', [file], [], '/data');
    await port.deleteVerified('/data', [file], [], '/data', { account: 'widget' });
    expect(h.prepared).toEqual(['delete_verified', 'delete_verified']);
    expect(h.scripts).toEqual(['delete_verified', 'delete_verified']);
  });

  it('runs delete_verified_service for the admin retry', async () => {
    const port = await createFilesTransferPort('source');
    await port.deleteVerified('/data', [file], [], '/data', { account: 'service' });
    expect(h.prepared).toEqual(['delete_verified_service']);
    expect(h.scripts).toEqual(['delete_verified_service']);
  });

  it('refuses with PACKAGE_OUTDATED, before deleting anything, when the package has no service action', async () => {
    h.withService = false;
    const port = await createFilesTransferPort('source');
    await expect(port.deleteVerified('/data', [file], [], '/data', { account: 'service' })).rejects.toMatchObject({
      name: 'TransferPortError', status: 409, code: 'PACKAGE_OUTDATED',
    } satisfies Partial<TransferPortError>);
    expect(h.scripts).toEqual([]);
  });
});
