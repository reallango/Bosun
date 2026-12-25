import { describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { DEFAULT_TRANSFER_LIMITS } from './types';
import { FakePort } from './testing/fake-port';

/**
 * The runtime answers HTTP 200 with whatever the dataset script printed, so a refused dataset (`{"error":"..."}`) is
 * `data`, not an exception. Read as a manifest that is an empty tree, so a folder outside the jail "verified 0 files".
 * These are the recorded payloads of the live failures.
 */
const fixtureDir = path.join(process.cwd(), 'test/widgets/files/transfer');
const payload = (name: string) => JSON.parse(fs.readFileSync(path.join(fixtureDir, name), 'utf8')) as Record<string, unknown>;

vi.mock('@/lib/widgets/runtime/execute', async () => {
  const local = await import('../../../test/widgets/files/transfer/local-runtime');
  return {
    ...local.executeMock(),
    loadDataset: async (_serverId: string, _loaded: unknown, id: string) => {
      const data = (globalThis as unknown as { __datasetPayload?: Record<string, unknown> }).__datasetPayload?.[id];
      if (data === undefined) throw new Error(`no recorded payload for the "${id}" dataset`);
      return { data, collectedAt: new Date().toISOString() };
    },
  };
});
vi.mock('./limits', async () => ({ loadTransferLimits: async () => ({ ...DEFAULT_TRANSFER_LIMITS }) }));

import { createFilesTransferPort, TransferPortError } from './adapter';
import { runTransferEngine } from './engine';

const setPayload = (data: Record<string, unknown>) => {
  (globalThis as unknown as { __datasetPayload?: Record<string, unknown> }).__datasetPayload = data;
};

const port = () => createFilesTransferPort('source');

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(TransferPortError);
    return (err as Error).message;
  }
  throw new Error('the call resolved; it had to be refused');
}

describe('a dataset that refuses its work is a failure, never an empty tree', () => {
  it('tree: a folder outside the jail throws the script message', async () => {
    setPayload({ tree: payload('error-outside-jail.json') });
    const source = await port();
    expect(await failure(source.tree('/home/bosun-user/xfer/o2', '/home/bosun-user/xfer'))).toBe('/home/bosun-user/xfer/o2 is outside the allowed folder');
  });

  it('tree: a permission failure throws the script message', async () => {
    setPayload({ tree: payload('error-permission.json') });
    const source = await port();
    expect(await failure(source.tree('/home/bosun-user/xfer/locked', '/home/bosun-user/xfer'))).toBe('permission denied');
  });

  it('tree: a missing folder throws rather than copying nothing', async () => {
    setPayload({ tree: payload('error-not-found.json') });
    const source = await port();
    expect(await failure(source.tree('/home/bosun-user/xfer/gone', '/home/bosun-user/xfer'))).toContain('does not exist');
  });

  it('hash: a refused file throws the script message', async () => {
    setPayload({ hash: payload('error-outside-jail.json') });
    const source = await port();
    expect(await failure(source.hash('/etc/passwd', '/home/bosun-user/xfer'))).toContain('outside the allowed folder');
  });

  it('stat: a genuinely absent parent is null, so a copy can create the name', async () => {
    setPayload({ list: payload('error-not-found.json') });
    const destination = await port();
    expect(await destination.stat('/home/bosun-user/xfer/new-name.txt', '/home/bosun-user/xfer')).toBeNull();
  });

  it('stat: "not a folder" is absent too, because the item cannot be under it', async () => {
    setPayload({ list: { error: 'not a folder' } });
    const destination = await port();
    expect(await destination.stat('/home/bosun-user/xfer/a.txt/child', '/home/bosun-user/xfer')).toBeNull();
  });

  it('stat: a path outside the jail throws instead of looking absent', async () => {
    setPayload({ list: payload('error-outside-jail.json') });
    const destination = await port();
    expect(await failure(destination.stat('/etc/cron.d/x', '/home/bosun-user/xfer'))).toContain('outside the allowed folder');
  });

  it('stat: a permission failure throws instead of looking absent', async () => {
    // The parent cannot be listed and the item itself cannot be opened either, so the item fallback keeps the refusal.
    setPayload({ list: payload('error-permission.json'), hash: payload('error-permission.json') });
    const destination = await port();
    expect(await failure(destination.stat('/home/bosun-user/xfer/locked/x', '/home/bosun-user/xfer'))).toBe('permission denied');
  });

  it('stat: a parent the account may not open answers from the item itself', async () => {
    // An SSH login is a network logon, so a parent such as C:\Users\Public is refused while a child with Modify rights
    // still opens. The listing of the parent fails, and the item itself answers: a folder is not a file.
    setPayload({ list: payload('error-permission.json'), hash: { error: 'the path is a folder, not a file' } });
    const destination = await port();
    expect(await destination.stat('C:\\Users\\Public\\lw', 'C:\\Users')).toEqual({ kind: 'dir', size: 0, modified: 0 });
  });

  it('the engine fails with the message and copies nothing', async () => {
    setPayload({ tree: payload('error-outside-jail.json') });
    const source = await port();
    const destination = new FakePort({ serverId: 'destination', family: 'posix', initial: { '/dest': { kind: 'dir' } } });
    const outcome = await runTransferEngine({
      jobId: 'job-1',
      request: {
        from: { serverId: 'source', path: '/home/bosun-user/xfer/o2', jail: '/home/bosun-user/xfer' },
        to: { serverId: 'destination', dir: '/dest' },
        mode: 'copy',
        conflict: 'skip',
      },
      source,
      destination,
      limits: DEFAULT_TRANSFER_LIMITS,
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.message).toContain('/home/bosun-user/xfer/o2 is outside the allowed folder');
    expect(outcome.message).not.toContain('0 files');
    expect(destination.calls.mkdir).toBe(0);
    expect(destination.calls.openUpload).toBe(0);
  });
});
