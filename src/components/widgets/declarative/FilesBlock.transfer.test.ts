/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const h = vi.hoisted(() => ({
  apiOn: true,
  loads: [] as { dataset: string; args: Record<string, string>; fresh: boolean }[],
  jobs: [] as unknown[],
  posts: [] as string[],
  auth: {
    user: {
      id: 'u1', username: 'operator', role: 'operator',
      permissions: { 'files.read': ['s1'], 'files.write': ['s2'], 'files.delete': ['s1'] } as Record<string, '*' | string[]>,
    },
    loading: false,
    can: () => true,
    canAny: () => true,
    refresh: async () => undefined,
    logout: async () => undefined,
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/dashboard/widget-size', () => ({ useWidgetSize: () => ({ size: 'md' }) }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => h.auth }));

import { FilesBlock } from './FilesBlock';

const action = (id: string, label: string) => ({
  id, label, permission: 'files.read', result: 'toast', after: 'refresh',
  params: { path: {}, name: {}, paths: {}, to: {}, dir: {}, recursive: {} },
});
const actions = new Map([
  ['open', action('open', 'Open')], ['preview', action('preview', 'Preview')], ['download', action('download', 'Download')],
  ['edit', action('edit', 'Edit')], ['rename', action('rename', 'Rename')], ['copy', action('copy', 'Copy')],
  ['move', action('move', 'Move')], ['delete', action('delete', 'Delete')], ['upload', action('upload', 'Upload')],
  ['new_folder', action('new_folder', 'New folder')], ['new_file', action('new_file', 'New file')],
]);
const block = {
  type: 'files' as const, dataset: 'list', roots: 'roots', capabilities: 'capabilities',
  open: 'open', preview: 'preview', download: 'download', edit: 'edit', rename: 'rename',
  copy: 'copy', move: 'move', delete: 'delete', upload: 'upload', newFolder: 'new_folder', newFile: 'new_file',
  label: 'Files',
};
const ctx = { config: {}, server: { name: 'Source' }, platform: { id: 'linux', family: 'posix' } } as never;
const ui = {
  serverId: 's1', widgetType: 'files', actions, busy: null,
  allowed: () => true,
  onAction: () => undefined, onActionWithRow: () => undefined, renderView: () => null, onCancelJob: () => undefined,
  loadDataset: async (dataset: string, args: Record<string, string> = {}, opts?: { fresh?: boolean }) => {
    h.loads.push({ dataset, args, fresh: !!opts?.fresh });
    if (dataset === 'roots') return { ok: true as const, data: { roots: [{ name: 'Root', path: '/' }] } };
    if (dataset === 'capabilities') return { ok: true as const, data: { pathStyle: 'posix' } };
    return {
      ok: true as const,
      data: {
        path: '/srv', items: [
          { name: 'a.txt', kind: 'file', size: 1024 },
          { name: 'folder', kind: 'dir' },
          { name: 'lnk', kind: 'link', target: 'a.txt' },
        ],
      },
    };
  },
};

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1', ownerUserId: 'u1',
    from: { serverId: 's1', path: '/srv/a.txt' }, to: { serverId: 's2', dir: '/backups' },
    mode: 'copy', conflict: 'skip', preserveMtime: true,
    status: 'running', phase: 'running',
    progress: { filesDone: 1, filesTotal: 4, bytesDone: 1024, bytesTotal: 4096, current: 'a.txt' },
    message: null, result: null, cancelRequested: false,
    createdAt: 1, updatedAt: 2, finishedAt: null, deleteSourceAvailable: false,
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
}

async function render(spec: typeof block = block) {
  act(() => { root.unmount(); });
  root = createRoot(host);
  act(() => { root.render(createElement(FilesBlock, { block: spec, ctx, ui } as never)); });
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

async function contextMenu(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
    await Promise.resolve();
  });
  await flush();
}

const row = (name: string) => host.querySelector(`[data-name="${name}"]`) as HTMLElement | null;
const toolbarButton = (label: string) => host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;
const menuItem = (text: string) => Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => (el.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.apiOn = true;
  h.loads = [];
  h.jobs = [];
  h.posts = [];
  h.auth.user.permissions = { 'files.read': ['s1'], 'files.write': ['s2'], 'files.delete': ['s1'] };
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path.startsWith('/api/transfers?limit=1')) {
      return h.apiOn ? jsonResponse({ data: { transfers: [] } }) : jsonResponse({ error: { message: 'Not found' } }, 404);
    }
    if (path.startsWith('/api/widgets/instances')) {
      return jsonResponse({ data: { instances: [
        { id: 'w2', widget_type: 'files', server_id: 's2', server_name: 'Backup', dashboard_id: 'd1' },
        { id: 'w3', widget_type: 'files', server_id: 's3', server_name: 'Archive', dashboard_id: 'd1' },
      ] } });
    }
    if (path.startsWith('/api/transfers?limit=50')) return jsonResponse({ data: { transfers: h.jobs } });
    if (path === '/api/transfers' && init?.method === 'POST') {
      h.posts.push(String(init.body));
      return jsonResponse({ data: { id: 'job-new' } }, 202);
    }
    if (path === '/api/widgets/w2') return jsonResponse({ data: { widget: { config: '{}' } } });
    if (path.includes('/api/servers/s2/widget-datasets/files/capabilities')) return jsonResponse({ data: { data: { pathStyle: 'posix' } } });
    if (path.includes('/api/servers/s2/widget-datasets/files/roots')) return jsonResponse({ data: { data: { roots: [{ name: 'Root', path: '/' }] } } });
    if (path.includes('/api/servers/s2/widget-datasets/files/list')) return jsonResponse({ data: { data: { path: '/', items: [{ name: 'backups', kind: 'dir' }] } } });
    return jsonResponse({ error: { message: `unexpected ${path}` } }, 500);
  });
  vi.stubGlobal('fetch', fetchMock);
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

describe('cross-server transfer entries in the File Manager', () => {
  it('are hidden when the transfer API is off', async () => {
    h.apiOn = false;
    await render();
    expect(toolbarButton('Copy to another server…')).toBeNull();
    expect(toolbarButton('Move to another server…')).toBeNull();
    await contextMenu(row('a.txt'));
    expect(menuItem('Copy to another server…')).toBeUndefined();
  });

  it('are hidden when the user may not write to any other server', async () => {
    h.auth.user.permissions = { 'files.read': ['s1'], 'files.delete': ['s1'] };
    await render();
    expect(toolbarButton('Copy to another server…')).toBeNull();
  });

  it('are hidden when the user may not delete on the source, but copy is still offered', async () => {
    h.auth.user.permissions = { 'files.read': ['s1'], 'files.write': ['s2'] };
    await render();
    expect(toolbarButton('Copy to another server…')).not.toBeNull();
    expect(toolbarButton('Move to another server…')).toBeNull();
  });

  it('offer only destinations with a File Manager the user may write to, and open the picker', async () => {
    await render();
    const copy = toolbarButton('Copy to another server…');
    expect(copy).not.toBeNull();
    expect(copy?.disabled).toBe(true);
    await click(row('a.txt'));
    expect(toolbarButton('Copy to another server…')?.disabled).toBe(false);
    await click(toolbarButton('Copy to another server…'));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    const options = Array.from(dialog.querySelectorAll('option')).map(option => option.textContent);
    expect(options).toContain('Backup');
    expect(options).not.toContain('Archive');
    expect(options).not.toContain('Source');
  });

  it('disable the entries with a reason for a link selection', async () => {
    await render();
    await click(row('lnk'));
    const copy = toolbarButton('Copy to another server…') as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
    expect(copy.title).toContain('Links and junctions are not copied');
    await contextMenu(row('lnk'));
    const entry = menuItem('Copy to another server…') as HTMLButtonElement;
    expect(entry.disabled).toBe(true);
    expect(entry.getAttribute('title')).toContain('Links and junctions are not copied');
  });

  it('show a running transfer from the list, so a reload resumes it', async () => {
    h.jobs = [job()];
    await render();
    const panel = document.querySelector('[aria-label="Cross-server transfers"]') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain('Copying');
    expect(panel.textContent).toContain('1 of 4 files');
    expect(panel.textContent).toContain('Source');
  });

  it('refresh the file list when a watched transfer finishes', async () => {
    h.jobs = [job()];
    await render();
    const before = h.loads.filter(load => load.dataset === 'list' && load.fresh).length;
    h.jobs = [job({ status: 'done', phase: 'done', result: {
      verified: true, copied: 4, moved: 0, deleted: [], verifiedRels: ['a.txt'], skipped: [], failed: [],
      sourceKept: true, sourceRoot: '/srv/a.txt', destinationRoot: '/backups/a.txt', bytesCopied: 4096,
      filesTotal: 4, bytesTotal: 4096, mtimeNotPreserved: [], mtimeNotPreservedCount: 0,
      deleteSkipped: [], deleteFailed: [], warnings: [], reason: 'done',
    } })];
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 2_150)); });
    await flush();
    const after = h.loads.filter(load => load.dataset === 'list' && load.fresh).length;
    expect(after).toBeGreaterThan(before);
    expect(document.body.textContent).toContain('Copy finished and verified');
  }, 10_000);
  it('offers transfers even when the widget has no local copy or move action', async () => {
    const { copy, move, ...noLocal } = block;
    void copy; void move;
    await render(noLocal as typeof block);
    await flush();
    expect(toolbarButton('Copy to another server…')).toBeTruthy();
  });

});
