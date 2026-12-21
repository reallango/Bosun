/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FilesTransferDialog } from './FilesTransferDialog';
import { MOVE_SAFETY_TEXT } from '@/lib/widgets/runtime/transfer-view';
import type { FileItem } from '@/lib/widgets/runtime/files';

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const file = (name: string, size = 1024): FileItem => ({ name, kind: 'file', size });

let host: HTMLDivElement;
let root: Root;

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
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

async function type(input: HTMLInputElement | null, value: string) {
  if (!input) throw new Error('input not found');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

async function pressEnter(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

async function choose(el: HTMLSelectElement | null, value: string) {
  if (!el) throw new Error('select not found');
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

const button = (text: string, scope: ParentNode = document.body) =>
  Array.from(scope.querySelectorAll('button')).find(el => (el.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;

const radio = (text: string, scope: ParentNode = document.body) =>
  Array.from(scope.querySelectorAll('input[type="radio"]')).find(el => (el.parentElement?.textContent ?? '').includes(text)) as HTMLInputElement | undefined;

interface RootFixture { name: string; path: string; label?: string; drive?: string; free?: number; total?: number }
interface ServerFixture {
  serverId: string;
  name: string;
  instanceId: string;
  config?: Record<string, unknown>;
  pathStyle?: 'posix' | 'windows';
  roots?: RootFixture[];
  list?: (path: string) => Array<Record<string, unknown>>;
}

let destinations: Array<{ serverId: string; name: string; instanceId: string }> = [];

function setup(options: {
  pathStyle?: 'posix' | 'windows'; roots?: RootFixture[]; jail?: string; postStatus?: number; postMessage?: string;
  servers?: ServerFixture[];
} = {}) {
  const calls: Array<{ url: string; body?: string }> = [];
  const fixtures: ServerFixture[] = options.servers ?? [{
    serverId: 's2', name: 'Backup', instanceId: 'w2',
    config: options.jail ? { jail: options.jail } : {},
    pathStyle: options.pathStyle ?? 'posix',
    roots: options.roots ?? [{ name: 'Root', path: '/' }],
  }];
  destinations = fixtures.map(fixture => ({ serverId: fixture.serverId, name: fixture.name, instanceId: fixture.instanceId }));
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body as string | undefined });
    const path = String(url);
    if (path.startsWith('/api/widgets/')) {
      const fixture = fixtures.find(entry => path === `/api/widgets/${entry.instanceId}`);
      if (!fixture) return jsonResponse({ error: { message: `unexpected ${path}` } }, 500);
      return jsonResponse({ data: { widget: { config: JSON.stringify(fixture.config ?? {}) } } });
    }
    const dataset = /^\/api\/servers\/([^/]+)\/widget-datasets\/files\/([^/?]+)/.exec(path);
    if (dataset) {
      const fixture = fixtures.find(entry => entry.serverId === decodeURIComponent(dataset[1]));
      if (!fixture) return jsonResponse({ error: { message: `unexpected ${path}` } }, 500);
      if (dataset[2] === 'capabilities') return jsonResponse({ data: { data: { pathStyle: fixture.pathStyle ?? 'posix' } } });
      if (dataset[2] === 'roots') return jsonResponse({ data: { data: { roots: fixture.roots ?? [{ name: 'Root', path: '/' }] } } });
      if (dataset[2] === 'list') {
        const args = JSON.parse(String(init?.body ?? '{}')).args as Record<string, string>;
        const items = fixture.list ? fixture.list(args.path) : [
          { name: 'backups', kind: 'dir' },
          { name: 'notes.txt', kind: 'file', size: 12 },
          { name: 'link', kind: 'link' },
        ];
        return jsonResponse({ data: { data: { path: args.path, items } } });
      }
    }
    if (path === '/api/transfers' && init?.method === 'POST') {
      if (options.postStatus && options.postStatus >= 400) return jsonResponse({ error: { message: options.postMessage ?? 'refused' } }, options.postStatus);
      const body = JSON.parse(String(init.body)) as { from: { path: string } };
      return jsonResponse({ data: { id: `job-${body.from.path.split(/[\\/]/).pop()}` } }, 202);
    }
    return jsonResponse({ error: { message: `unexpected ${path}` } }, 500);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock, destinations };
}

function dialog(overrides: Record<string, unknown> = {}) {
  return createElement(FilesTransferDialog, {
    mode: 'copy',
    items: [file('a.txt')],
    sourceFolder: '/srv/data',
    sourceServerId: 's1',
    sourceStyle: 'posix',
    sourceJail: '/srv',
    destinations,
    widgetType: 'files',
    dataset: 'list',
    rootsDataset: 'roots',
    capabilitiesDataset: 'capabilities',
    pathParam: 'path',
    argMap: { jail: 'jail' },
    onClose: () => undefined,
    onStarted: () => undefined,
    ...overrides,
  } as never);
}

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

describe('the cross-server transfer dialog', () => {
  it('shows the destination server, browses its folders and shows only folders', async () => {
    const { calls } = setup();
    await render(dialog());
    expect((document.querySelector('[aria-label="Destination server"]') as HTMLSelectElement).value).toBe('s2');
    expect(document.body.textContent).toContain('Backup');
    expect(document.body.textContent).toContain('backups');
    expect(document.body.textContent).not.toContain('notes.txt');
    expect(document.body.textContent).not.toContain('link');
    const listCall = calls.find(call => call.url.includes('/widget-datasets/files/list'));
    expect(JSON.parse(String(listCall?.body))).toEqual({ args: { path: '/' } });
  });

  it('follows a folder and shows the move safety wording exactly', async () => {
    setup();
    await render(dialog({ mode: 'move' }));
    expect(document.body.textContent).toContain(MOVE_SAFETY_TEXT);
    await click(button('backups', document.body));
    expect((document.querySelector('[aria-label="Destination folder path"]') as HTMLInputElement).value).toBe('/backups');
    expect(document.body.textContent).toContain(MOVE_SAFETY_TEXT);
  });

  it('summarises the copy on the confirm step and posts the request', async () => {
    const { calls } = setup();
    const onStarted = vi.fn();
    await render(dialog({ onStarted, items: [file('a.txt', 2048), { name: 'dir', kind: 'dir' }] }));
    await click(button('backups', document.body));
    await click(radio('Keep both', document.body));
    await click(button('Review…', document.body));
    expect(document.body.textContent).toContain('Copy 2 items to another server?');
    expect(document.body.textContent).toContain('Total size 2.0 KB.');
    expect(document.body.textContent).toContain('copied under a different name');
    expect(document.body.textContent).toContain('Folders are never replaced in place');
    expect(document.body.textContent).not.toContain(MOVE_SAFETY_TEXT);
    await click(button('Start 2 transfers', document.body));
    const posts = calls.filter(call => call.url === '/api/transfers' && call.body);
    expect(posts).toHaveLength(2);
    expect(JSON.parse(String(posts[0].body))).toEqual({
      from: { serverId: 's1', path: '/srv/data/a.txt', jail: '/srv' },
      to: { serverId: 's2', dir: '/backups' },
      mode: 'copy', conflict: 'rename', preserveMtime: true,
    });
    expect(onStarted).toHaveBeenCalledWith(['job-a.txt', 'job-dir']);
  });

  it('posts a move with the chosen conflict and without mtime when it is unchecked', async () => {
    const { calls } = setup();
    const onStarted = vi.fn();
    await render(dialog({ mode: 'move', onStarted }));
    await click(button('backups', document.body));
    await click(radio('Replace it', document.body));
    const mtime = Array.from(document.querySelectorAll('input[type="checkbox"]')).find(input => (input.parentElement?.textContent ?? '').includes('Preserve the modified time')) as HTMLInputElement;
    await click(mtime);
    await click(button('Review…', document.body));
    expect(document.body.textContent).toContain(MOVE_SAFETY_TEXT);
    await click(button('Start the move', document.body));
    const post = calls.find(call => call.url === '/api/transfers' && call.body);
    expect(JSON.parse(String(post?.body))).toEqual({
      from: { serverId: 's1', path: '/srv/data/a.txt', jail: '/srv' },
      to: { serverId: 's2', dir: '/backups' },
      mode: 'move', conflict: 'overwrite', preserveMtime: false,
    });
    expect(onStarted).toHaveBeenCalledWith(['job-a.txt']);
  });

  it('shows an API refusal verbatim and does not start anything', async () => {
    setup({ postStatus: 409, postMessage: 'The File Manager widget package is not installed, so cross-server transfers are not available' });
    const onStarted = vi.fn();
    await render(dialog({ onStarted }));
    await click(button('backups', document.body));
    await click(button('Review…', document.body));
    await click(button('Start the copy', document.body));
    expect(document.body.textContent).toContain('The File Manager widget package is not installed, so cross-server transfers are not available');
    expect(onStarted).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Back'); // the dialog stays open so the error can be read
  });

  it('starts at the destination jail and sends it with the request', async () => {
    const { calls } = setup({ jail: '/srv/backups' });
    await render(dialog());
    const input = document.querySelector('[aria-label="Destination folder path"]') as HTMLInputElement;
    expect(input.value).toBe('/srv/backups');
    const listCall = calls.find(call => call.url.includes('/widget-datasets/files/list'));
    expect(JSON.parse(String(listCall?.body))).toEqual({ args: { jail: '/srv/backups', path: '/srv/backups' } });
    await click(button('Review…', document.body));
    await click(button('Start the copy', document.body));
    const post = calls.find(call => call.url === '/api/transfers' && call.body);
    expect(JSON.parse(String(post?.body))).toMatchObject({ to: { serverId: 's2', dir: '/srv/backups', jail: '/srv/backups' } });
  });

  it('reviews a typed destination path without a separate Go click', async () => {
    const { calls } = setup();
    await render(dialog());
    const input = document.querySelector('[aria-label="Destination folder path"]') as HTMLInputElement;
    await type(input, '/srv/typed');
    await click(button('Review…', document.body));
    expect(document.body.textContent).toContain('(/srv/typed)');
    await click(button('Start the copy', document.body));
    const post = calls.find(call => call.url === '/api/transfers' && call.body);
    expect(JSON.parse(String(post?.body))).toMatchObject({ to: { serverId: 's2', dir: '/srv/typed' } });
  });

  it('uses Windows paths and the destination drive list', async () => {
    const { calls } = setup({ pathStyle: 'windows', roots: [{ name: 'C:', path: 'C:\\' }, { name: 'D:', path: 'D:\\' }] });
    await render(dialog());
    const input = document.querySelector('[aria-label="Destination folder path"]') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('C:\\Backups');
    expect(document.body.textContent).toContain('This PC');
    await click(button('C:', document.body));
    expect(input.value).toBe('C:\\');
    const listCall = calls.find(call => call.url.includes('/widget-datasets/files/list'));
    expect(JSON.parse(String(listCall?.body))).toEqual({ args: { path: 'C:\\' } });
    await type(input, 'C:\\Backups');
    await pressEnter(input);
    await click(button('Review…', document.body));
    await click(button('Start the copy', document.body));
    const post = calls.find(call => call.url === '/api/transfers' && call.body);
    expect(JSON.parse(String(post?.body))).toMatchObject({ to: { serverId: 's2', dir: 'C:\\Backups' } });
  });

  it('refuses the drives level as a destination folder', async () => {
    setup({ pathStyle: 'windows', roots: [{ name: 'C:', path: 'C:\\' }] });
    await render(dialog());
    expect(document.body.textContent).toContain('Choose a drive and a folder, not the drive list.');
    expect((button('Review…', document.body) as HTMLButtonElement).disabled).toBe(true);
  });

  it('asks the destination server for capabilities with no arguments and uses its own datasets', async () => {
    const { calls } = setup();
    await render(dialog());
    const capabilities = calls.find(call => call.url.includes('/widget-datasets/files/capabilities'));
    expect(capabilities?.url).toBe('/api/servers/s2/widget-datasets/files/capabilities');
    expect(JSON.parse(String(capabilities?.body))).toEqual({ args: {} });
    const roots = calls.find(call => call.url.includes('/widget-datasets/files/roots'));
    expect(roots?.url).toContain('/api/servers/s2/');
    const list = calls.find(call => call.url.includes('/widget-datasets/files/list'));
    expect(list?.url).toContain('/api/servers/s2/');
  });

  it('switches path style and start folder when the destination server changes', async () => {
    const { calls } = setup({ servers: [
      { serverId: 's2', name: 'Linux', instanceId: 'w2', pathStyle: 'posix', config: { jail: '/srv/backups' }, roots: [{ name: 'Root', path: '/' }] },
      { serverId: 's3', name: 'Windows', instanceId: 'w3', pathStyle: 'windows', config: { jail: 'C:\\bosun-sweep-scratch' }, roots: [{ name: 'C:', path: 'C:\\', label: 'System', drive: 'fixed' }] },
    ] });
    await render(dialog());
    const select = document.querySelector('[aria-label="Destination server"]') as HTMLSelectElement;
    const input = document.querySelector('[aria-label="Destination folder path"]') as HTMLInputElement;
    expect(document.body.textContent).toContain('POSIX paths');
    expect(input.value).toBe('/srv/backups');
    await choose(select, 's3');
    expect(document.body.textContent).toContain('Windows paths');
    expect(document.body.textContent).not.toContain('POSIX paths');
    expect(input.value).toBe('C:\\bosun-sweep-scratch');
    expect(calls.some(call => call.url.includes('/api/servers/s3/widget-datasets/files/capabilities'))).toBe(true);
    const list = calls.find(call => call.url.includes('/api/servers/s3/widget-datasets/files/list'));
    expect(JSON.parse(String(list?.body))).toEqual({ args: { jail: 'C:\\bosun-sweep-scratch', path: 'C:\\bosun-sweep-scratch' } });
    await choose(select, 's2');
    expect(document.body.textContent).toContain('POSIX paths');
    expect(input.value).toBe('/srv/backups');
  });

  it('accepts a typed C:\\ path for Windows and refuses a POSIX path', async () => {
    const { calls } = setup({ pathStyle: 'windows', roots: [{ name: 'C:', path: 'C:\\' }] });
    await render(dialog());
    const input = document.querySelector('[aria-label="Destination folder path"]') as HTMLInputElement;
    await type(input, '/x');
    expect(document.body.textContent).toContain('A Windows path starts with a drive letter');
    expect((button('Review…', document.body) as HTMLButtonElement).disabled).toBe(true);
    await type(input, 'C:\\x');
    await click(button('Review…', document.body));
    expect(document.body.textContent).toContain('(C:\\x)');
    await click(button('Start the copy', document.body));
    const post = calls.find(call => call.url === '/api/transfers' && call.body);
    expect(JSON.parse(String(post?.body))).toMatchObject({ to: { serverId: 's2', dir: 'C:\\x' } });
  });

  it('refuses a Windows path for a POSIX destination and accepts a POSIX path', async () => {
    const { calls } = setup();
    await render(dialog());
    const input = document.querySelector('[aria-label="Destination folder path"]') as HTMLInputElement;
    await type(input, 'C:\\x');
    expect(document.body.textContent).toContain('This server uses POSIX paths');
    expect((button('Review…', document.body) as HTMLButtonElement).disabled).toBe(true);
    await type(input, '/srv/x');
    await click(button('Review…', document.body));
    expect(document.body.textContent).toContain('(/srv/x)');
    await click(button('Start the copy', document.body));
    const post = calls.find(call => call.url === '/api/transfers' && call.body);
    expect(JSON.parse(String(post?.body))).toMatchObject({ to: { serverId: 's2', dir: '/srv/x' } });
  });

  it('sends the destination jail, not the source jail', async () => {
    const { calls } = setup({ servers: [
      { serverId: 's3', name: 'Windows', instanceId: 'w3', pathStyle: 'windows', config: { jail: 'C:\\bosun-sweep-scratch' }, roots: [{ name: 'C:', path: 'C:\\' }] },
    ] });
    await render(dialog());
    const input = document.querySelector('[aria-label="Destination folder path"]') as HTMLInputElement;
    await type(input, 'C:\\bosun-sweep-scratch\\xfer');
    await click(button('Review…', document.body));
    await click(button('Start the copy', document.body));
    const post = calls.find(call => call.url === '/api/transfers' && call.body);
    expect(JSON.parse(String(post?.body))).toMatchObject({
      from: { serverId: 's1', path: '/srv/data/a.txt', jail: '/srv' },
      to: { serverId: 's3', dir: 'C:\\bosun-sweep-scratch\\xfer', jail: 'C:\\bosun-sweep-scratch' },
    });
  });

  it('shows drive letters and free space in the drives view', async () => {
    setup({ pathStyle: 'windows', roots: [{ name: 'C:', path: 'C:\\', label: 'System', drive: 'fixed', free: 50 * 1024 ** 3, total: 100 * 1024 ** 3 }] });
    await render(dialog());
    expect(document.body.textContent).toContain('C: · System');
    expect(document.body.textContent).toContain('50 GB free of 100 GB');
  });
});
