/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FilesTransferPanel, useTransferJobs } from './FilesTransferPanel';
import { deleteSourcePlan, transferProgressView, type TransferView } from '@/lib/widgets/runtime/transfer-view';
import type { TransferResult } from '@/lib/transfer/types';

function job(overrides: Partial<TransferView> = {}): TransferView {
  return {
    id: 'job-1',
    ownerUserId: 'u1',
    from: { serverId: 's1', path: '/srv/data' },
    to: { serverId: 's2', dir: '/backups' },
    mode: 'copy',
    conflict: 'skip',
    preserveMtime: true,
    status: 'running',
    phase: 'running',
    progress: { filesDone: 1, filesTotal: 4, bytesDone: 1024, bytesTotal: 4096, current: 'a.txt' },
    message: null,
    result: null,
    cancelRequested: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    finishedAt: null,
    deleteSourceAvailable: false,
    ...overrides,
  };
}

function result(overrides: Partial<TransferResult> = {}): Omit<TransferResult, 'verifiedHashes'> {
  return {
    verified: true,
    copied: 4,
    moved: 0,
    deleted: [],
    verifiedRels: ['a.txt', 'b.txt'],
    skipped: [],
    failed: [],
    sourceKept: true,
    sourceRoot: '/srv/data',
    destinationRoot: '/backups/data',
    bytesCopied: 4096,
    filesTotal: 4,
    bytesTotal: 4096,
    mtimeNotPreserved: [],
    mtimeNotPreservedCount: 0,
    deleteSkipped: [],
    deleteFailed: [],
    warnings: [],
    reason: 'done',
    ...overrides,
  };
}

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const nameOf = (id: string) => (id === 's2' ? 'Backup' : 'Source');
const noop = async () => undefined;

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

async function render(node: React.ReactNode) {
  act(() => { root.render(node); });
  await flush();
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

const button = (text: string, scope: ParentNode = document.body) =>
  Array.from(scope.querySelectorAll('button')).find(el => (el.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the transfer panel', () => {
  it('shows the phase, counts, speed and cancel for a running job', async () => {
    const onCancel = vi.fn(noop);
    await render(createElement(FilesTransferPanel, {
      jobs: [job()], speeds: { 'job-1': '12.0 KB/s' }, nameOf, onCancel, onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain('Copying');
    expect(host.textContent).toContain('1 of 4 files');
    expect(host.textContent).toContain('1.0 KB of 4.0 KB');
    expect(host.textContent).toContain('12.0 KB/s');
    expect(host.textContent).toContain('a.txt');
    const bar = host.querySelector('[role="progressbar"]') as HTMLElement;
    expect(bar.getAttribute('aria-valuenow')).toBe('25');
    await click(button('Cancel', host));
    expect(onCancel).toHaveBeenCalledWith('job-1');
  });

  it('shows a verified copy result', async () => {
    await render(createElement(FilesTransferPanel, {
      jobs: [job({ status: 'done', phase: 'done', result: result(), deleteSourceAvailable: true })],
      nameOf, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain('Copy finished and verified');
    expect(host.textContent).toContain('4 files of 4 files copied and verified by content.');
    expect(host.textContent).toContain('Delete the source myself…');
  });

  it('shows where a partial copy was left behind, with the server name, and offers no cleanup', async () => {
    await render(createElement(FilesTransferPanel, {
      jobs: [job({
        status: 'failed', phase: 'failed', message: 'Interrupted: Bosun restarted before the transfer finished; the source was not changed',
        result: result({
          verified: false, copied: 1,
          warnings: ['Bosun restarted before the transfer finished', 'A partial copy was left at /backups/.bosun-transfer-job-1 on s2; it is safe to delete'],
          leftovers: [{ serverId: 's2', path: '/backups/.bosun-transfer-job-1', reason: 'the hidden staging folder of a copy that has not finished' }],
        }),
      })],
      nameOf, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain('Left at the destination');
    expect(host.textContent).toContain('A partial copy was left at /backups/.bosun-transfer-job-1 on Backup; it is safe to delete');
    expect(host.textContent).toContain('Interrupted: Bosun restarted before the transfer finished');
    // Said once, not twice: the stored sentence that could only name the server id is not repeated.
    expect(host.textContent?.match(/A partial copy was left at /g)).toHaveLength(1);
    expect(host.textContent).not.toMatch(/clean up|delete the leftover|remove it/i);
  });

  it('shows a move that kept its source with the exact statement and the not-deleted reasons', async () => {
    await render(createElement(FilesTransferPanel, {
      jobs: [job({
        mode: 'move', status: 'done', phase: 'done', deleteSourceAvailable: true,
        result: result({ moved: 1, deleted: ['a.txt'], sourceKept: true, deleteFailed: [{ rel: 'b.txt', reason: 'changed since the copy' }] }),
      })],
      nameOf, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain('Move finished; the original was kept');
    expect(host.textContent).toContain('The original was kept.');
    expect(host.textContent).toContain('Not deleted');
    expect(host.textContent).toContain('b.txt: changed since the copy');
  });

  it('shows a failed verification with the reason and only the acknowledged all-scope delete', async () => {
    const onDeleteSource = vi.fn(async () => ({ deleted: ['a.txt'], skipped: [], failed: [], sourceKept: false }));
    await render(createElement(FilesTransferPanel, {
      jobs: [job({
        mode: 'move', status: 'failed', phase: 'failed', deleteSourceAvailable: true,
        result: result({ verified: false, copied: 1, filesTotal: 3, verifiedRels: ['a.txt'], failed: [{ rel: 'b.txt', reason: 'hash mismatch', stage: 'verify' }], sourceKept: true }),
      })],
      nameOf, onCancel: vi.fn(), onDeleteSource, onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain('Transfer failed');
    expect(host.textContent).toContain('hash mismatch');
    expect(host.textContent).toContain('The original was kept.');
    await click(button('Delete the source myself…', host));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('never verified');
    expect(dialog.textContent).toContain('b.txt');
    const confirm = button('Delete unverified source items', dialog) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    const checkbox = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await click(checkbox);
    expect((button('Delete unverified source items', dialog) as HTMLButtonElement).disabled).toBe(false);
    await click(button('Delete unverified source items', dialog));
    expect(onDeleteSource).toHaveBeenCalledWith('job-1', expect.objectContaining({ scope: 'all', acknowledge: 'unverified' }));
    expect(dialog.textContent).toContain('The original was removed.');
  });

  it('names the exact verified files in the delete-source dialog and posts the verified scope', async () => {
    const onDeleteSource = vi.fn(async () => ({ deleted: ['a.txt', 'b.txt'], skipped: [], failed: [], sourceKept: false }));
    await render(createElement(FilesTransferPanel, {
      jobs: [job({ status: 'done', phase: 'done', result: result({ verifiedRels: ['a.txt', 'b.txt'] }), deleteSourceAvailable: true })],
      nameOf, onCancel: vi.fn(), onDeleteSource, onDismiss: vi.fn(),
    }));
    await click(button('Delete the source myself…', host));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('Delete 2 verified source files?');
    expect(dialog.textContent).toContain('a.txt');
    expect(dialog.textContent).toContain('b.txt');
    expect(dialog.textContent).not.toContain('I understand that files which were not verified');
    await click(button('Delete 2 verified files', dialog));
    expect(onDeleteSource).toHaveBeenCalledWith('job-1', expect.objectContaining({ scope: 'verified', acknowledge: null }));
  });

  it('never offers the source delete while the job runs', async () => {
    await render(createElement(FilesTransferPanel, {
      jobs: [job({ deleteSourceAvailable: true })], nameOf, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).not.toContain('Delete the source myself…');
  });

  it('hides the source delete from a caller without the source delete permission', async () => {
    await render(createElement(FilesTransferPanel, {
      jobs: [job({ status: 'done', phase: 'done', result: result(), deleteSourceAvailable: true })],
      nameOf, canDeleteSource: () => false, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain('Copy finished and verified');
    expect(host.textContent).not.toContain('Delete the source myself…');
  });

  it('shows a cancelled result', async () => {
    await render(createElement(FilesTransferPanel, {
      jobs: [job({ status: 'cancelled', phase: 'cancelled', deleteSourceAvailable: true, result: result({ copied: 2, verified: false, verifiedRels: ['a.txt'], sourceKept: true }) })],
      nameOf, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain('Transfer cancelled');
    expect(host.textContent).toContain('The transfer was cancelled');
  });

  it('shows an API error verbatim and lets it be dismissed', async () => {
    const onClearError = vi.fn();
    await render(createElement(FilesTransferPanel, {
      jobs: [], error: 'The source deletion has already started', nameOf, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(), onClearError,
    }));
    expect(host.textContent).toContain('The source deletion has already started');
    await click(host.querySelector('[aria-label="Dismiss the transfer error"]'));
    expect(onClearError).toHaveBeenCalled();
  });
});

function Harness({ onFinished }: { onFinished: (job: TransferView) => void }) {
  const state = useTransferJobs({ serverId: 's1', enabled: true, pollMs: 10, onFinished });
  const [error, setError] = useState('');
  const plan = state.jobs[0] ? deleteSourcePlan(state.jobs[0]) : null;
  return createElement('div', null,
    createElement('span', { 'data-testid': 'count' }, String(state.jobs.length)),
    createElement('span', { 'data-testid': 'phase' }, state.jobs[0] ? transferProgressView(state.jobs[0]).phase : ''),
    createElement('span', { 'data-testid': 'error' }, error),
    createElement('button', { onClick: () => state.watch(['job-2']) }, 'watch'),
    createElement('button', { onClick: () => { void state.cancel('job-1').catch(err => setError(err.message)); } }, 'cancel'),
    createElement('button', { onClick: () => { if (plan) void state.deleteSource('job-1', plan).catch(err => setError(err.message)); } }, 'delete-source'),
  );
}

describe('the transfer job poller', () => {
  it('loads the list, polls a running job, resumes after a reload and reports the finish once', async () => {
    let list = [job()];
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith('/api/transfers?limit=')) return jsonResponse({ data: { transfers: list } });
      return jsonResponse({ error: { message: 'unexpected' } }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onFinished = vi.fn();

    await render(createElement(Harness, { onFinished }));
    expect(fetchMock).toHaveBeenCalledWith('/api/transfers?limit=50', undefined);
    expect(host.querySelector('[data-testid="count"]')?.textContent).toBe('1');
    expect(host.querySelector('[data-testid="phase"]')?.textContent).toBe('Copying');

    list = [job({ status: 'done', phase: 'done', result: result(), deleteSourceAvailable: true })];
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
    expect(host.querySelector('[data-testid="phase"]')?.textContent).toBe('Finished');
    expect(onFinished).toHaveBeenCalledTimes(1);

    // A reload starts again from the list; a job that is still running is watched and its finish refreshes once.
    list = [job()];
    act(() => { root.unmount(); });
    root = createRoot(host);
    const onFinishedAgain = vi.fn();
    await render(createElement(Harness, { onFinished: onFinishedAgain }));
    expect(host.querySelector('[data-testid="count"]')?.textContent).toBe('1');
    expect(host.querySelector('[data-testid="phase"]')?.textContent).toBe('Copying');
    expect(onFinishedAgain).not.toHaveBeenCalled();
  });

  it('shows a job that finished recently, but does not treat it as this page finishing it', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith('/api/transfers?limit=')) {
        return jsonResponse({ data: { transfers: [job({ status: 'done', phase: 'done', result: result(), finishedAt: Date.now() })] } });
      }
      return jsonResponse({ error: { message: 'unexpected' } }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onFinished = vi.fn();
    await render(createElement(Harness, { onFinished }));
    expect(host.querySelector('[data-testid="count"]')?.textContent).toBe('1');
    expect(host.querySelector('[data-testid="phase"]')?.textContent).toBe('Finished');
    expect(onFinished).not.toHaveBeenCalled();
  });

  it('watches a new job id and picks it up from the list', async () => {
    let list = [job()];
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith('/api/transfers?limit=')) return jsonResponse({ data: { transfers: list } });
      return jsonResponse({ error: { message: 'unexpected' } }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    await render(createElement(Harness, { onFinished: vi.fn() }));
    list = [job(), job({ id: 'job-2', progress: { filesDone: 0, filesTotal: 1, bytesDone: 0, bytesTotal: 1, current: null } })];
    await click(button('watch', host));
    expect(host.querySelector('[data-testid="count"]')?.textContent).toBe('2');
  });

  it('shows a cancel refusal from the API verbatim', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith('/api/transfers?limit=')) return jsonResponse({ data: { transfers: [job({ status: 'deleting', phase: 'deleting' })] } });
      if (String(url).endsWith('/cancel')) return jsonResponse({ error: { message: 'The source deletion has already started; stopping it would leave the source half deleted' } }, 409);
      return jsonResponse({ error: { message: 'unexpected' } }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    await render(createElement(Harness, { onFinished: vi.fn() }));
    await click(button('cancel', host));
    expect(host.querySelector('[data-testid="error"]')?.textContent).toBe('The source deletion has already started; stopping it would leave the source half deleted');
  });

  it('posts the delete-source body for the plan and reloads the list', async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body as string | undefined });
      if (String(url).startsWith('/api/transfers?limit=')) {
        return jsonResponse({ data: { transfers: [job({ status: 'done', phase: 'done', result: result({ verifiedRels: ['a.txt'] }), deleteSourceAvailable: true, finishedAt: Date.now() })] } });
      }
      if (String(url).endsWith('/delete-source')) return jsonResponse({ data: { deleted: ['a.txt'], skipped: [], failed: [], sourceKept: false } });
      return jsonResponse({ error: { message: 'unexpected' } }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    await render(createElement(Harness, { onFinished: vi.fn() }));
    await click(button('delete-source', host));
    const post = calls.find(call => call.url.endsWith('/delete-source'));
    expect(post?.body).toBe(JSON.stringify({ confirm: true, scope: 'verified' }));
    expect(calls.filter(call => call.url.startsWith('/api/transfers?limit=')).length).toBeGreaterThan(1);
  });
});

describe('a source delete refused for want of permission', () => {
  const refusedJob = () => job({
    mode: 'move', status: 'done', phase: 'done', deleteSourceAvailable: true,
    result: result({
      verifiedRels: ['a.txt', 'b.txt'],
      moved: 1,
      deleted: ['a.txt'],
      sourceKept: true,
      deleteFailed: [{ rel: 'b.txt', reason: 'cannot delete the item: permission denied' }],
    }),
  });
  const FRIENDLY = 'does not have permission to remove these items';

  it('shows the explanation instead of the raw text, with the reasons under a details toggle', async () => {
    await render(createElement(FilesTransferPanel, {
      jobs: [refusedJob()], nameOf, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain(FRIENDLY);
    expect(host.textContent).toContain('1 source item deleted; 1 item still there');
    expect(host.textContent).toContain('nothing unverified was deleted');
    const details = host.querySelector('details') as HTMLElement;
    expect(details).toBeTruthy();
    expect(details.querySelector('summary')?.textContent).toContain('Technical details');
    expect(details.textContent).toContain('cannot delete the item: permission denied');
    // Without files.admin there is no prompt and no hint of a button.
    expect(host.textContent).not.toContain('Retry as admin');
    expect(host.textContent).not.toContain('This needs the admin account');
  });

  it('offers the admin retry to a caller who may use the service account, and posts account: service', async () => {
    const onDeleteSource = vi.fn(async () => ({ deleted: ['b.txt'], skipped: [], failed: [], sourceKept: false }));
    await render(createElement(FilesTransferPanel, {
      jobs: [refusedJob()], nameOf, canDeleteSource: () => true, canUseServiceAccount: () => true,
      onCancel: vi.fn(), onDeleteSource, onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain('This needs the admin account. Retry with it?');
    await click(button('Retry as admin', host));
    expect(onDeleteSource).toHaveBeenCalledWith('job-1', expect.objectContaining({ scope: 'verified' }), { account: 'service' });
  });

  it('lets the prompt be cancelled without a request', async () => {
    const onDeleteSource = vi.fn(async () => ({ deleted: [], skipped: [], failed: [], sourceKept: true }));
    await render(createElement(FilesTransferPanel, {
      jobs: [refusedJob()], nameOf, canUseServiceAccount: () => true,
      onCancel: vi.fn(), onDeleteSource, onDismiss: vi.fn(),
    }));
    await click(button('Cancel', host));
    expect(host.textContent).not.toContain('This needs the admin account');
    expect(onDeleteSource).not.toHaveBeenCalled();
  });

  it('shows the API message when the admin retry itself is refused', async () => {
    const onDeleteSource = vi.fn(async () => { throw new Error('Not permitted: requires the "Change ownership and permissions" permission'); });
    await render(createElement(FilesTransferPanel, {
      jobs: [refusedJob()], nameOf, canUseServiceAccount: () => true,
      onCancel: vi.fn(), onDeleteSource, onDismiss: vi.fn(),
    }));
    await click(button('Retry as admin', host));
    expect(host.textContent).toContain('requires the "Change ownership and permissions" permission');
  });

  it('says plainly when the admin account was refused too, and stops offering the same retry', async () => {
    await render(createElement(FilesTransferPanel, {
      jobs: [job({
        mode: 'move', status: 'done', phase: 'done', deleteSourceAvailable: true,
        result: result({
          verifiedRels: ['a.txt', 'b.txt'], deleted: [], sourceKept: true,
          deleteFailed: [{ rel: 'b.txt', reason: 'permission denied' }],
          manualDelete: {
            scope: 'verified', account: 'service', deleted: [], skipped: [],
            failed: [{ rel: 'b.txt', reason: 'permission denied' }], serviceFailed: ['b.txt'], at: 1,
          },
        }),
      })],
      nameOf, canUseServiceAccount: () => true, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain('the admin account could not delete these either');
    expect(host.textContent).not.toContain('This needs the admin account');
  });

  it('keeps the prompt after a partial retry, for the item the admin account has not tried', async () => {
    await render(createElement(FilesTransferPanel, {
      jobs: [job({
        mode: 'move', status: 'failed', phase: 'failed', deleteSourceAvailable: true,
        result: result({
          verifiedRels: ['a.txt', 'b.txt', 'c.txt'], deleted: ['a.txt'], sourceKept: true,
          deleteFailed: [
            { rel: 'b.txt', reason: 'permission denied' },
            { rel: 'c.txt', reason: 'permission denied' },
          ],
          failed: [{ rel: 'b.txt', reason: 'permission denied', stage: 'delete' }, { rel: 'c.txt', reason: 'permission denied', stage: 'delete' }],
          manualDelete: {
            scope: 'verified', account: 'service', deleted: [], skipped: [],
            failed: [{ rel: 'b.txt', reason: 'permission denied' }], serviceFailed: ['b.txt'], at: 1,
          },
        }),
      })],
      nameOf, canUseServiceAccount: () => true, onCancel: vi.fn(), onDeleteSource: vi.fn(), onDismiss: vi.fn(),
    }));
    expect(host.textContent).toContain(FRIENDLY);
    expect(host.textContent).toContain('This needs the admin account. Retry with it?');
  });

  it('disables the retry button while the request runs', async () => {
    let release: (value: { deleted: string[]; skipped: never[]; failed: never[]; sourceKept: boolean }) => void = () => undefined;
    const onDeleteSource = vi.fn(() => new Promise<{ deleted: string[]; skipped: never[]; failed: never[]; sourceKept: boolean }>(resolve => { release = resolve; }));
    await render(createElement(FilesTransferPanel, {
      jobs: [refusedJob()], nameOf, canUseServiceAccount: () => true,
      onCancel: vi.fn(), onDeleteSource, onDismiss: vi.fn(),
    }));
    await click(button('Retry as admin', host));
    const busy = button('Retrying', host)!;
    expect(busy).toBeTruthy();
    expect(busy.disabled).toBe(true);
    expect(onDeleteSource).toHaveBeenCalledTimes(1);
    await act(async () => { release({ deleted: ['b.txt'], skipped: [], failed: [], sourceKept: false }); await Promise.resolve(); });
    await flush();
    expect(button('Retry as admin', host)?.disabled).toBe(false);
  });
});
