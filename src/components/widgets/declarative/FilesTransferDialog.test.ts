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

const button = (text: string, scope: ParentNode = document.body) =>
  Array.from(scope.querySelectorAll('button')).find(el => (el.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;

const radio = (text: string, scope: ParentNode = document.body) =>
  Array.from(scope.querySelectorAll('input[type="radio"]')).find(el => (el.parentElement?.textContent ?? '').includes(text)) as HTMLInputElement | undefined;

function setup(options: { pathStyle?: 'posix' | 'windows'; roots?: Array<{ name: string; path: string }>; jail?: string; postStatus?: number; postMessage?: string } = {}) {
  const calls: Array<{ url: string; body?: string }> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body as string | undefined });
    const path = String(url);
    if (path === '/api/widgets/w2') return jsonResponse({ data: { widget: { config: JSON.stringify(options.jail ? { jail: options.jail } : {}) } } });
    if (path.includes('/widget-datasets/files/capabilities')) return jsonResponse({ data: { data: { pathStyle: options.pathStyle ?? 'posix' } } });
    if (path.includes('/widget-datasets/files/roots')) return jsonResponse({ data: { data: { roots: options.roots ?? [{ name: 'Root', path: '/' }] } } });
    if (path.includes('/widget-datasets/files/list')) {
      const args = JSON.parse(String(init?.body ?? '{}')).args as Record<string, string>;
      return jsonResponse({ data: { data: { path: args.path, items: [
        { name: 'backups', kind: 'dir' },
        { name: 'notes.txt', kind: 'file', size: 12 },
        { name: 'link', kind: 'link' },
      ] } } });
    }
    if (path === '/api/transfers' && init?.method === 'POST') {
      if (options.postStatus && options.postStatus >= 400) return jsonResponse({ error: { message: options.postMessage ?? 'refused' } }, options.postStatus);
      const body = JSON.parse(String(init.body)) as { from: { path: string } };
      return jsonResponse({ data: { id: `job-${body.from.path.split('/').pop()}` } }, 202);
    }
    return jsonResponse({ error: { message: `unexpected ${path}` } }, 500);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

function dialog(overrides: Record<string, unknown> = {}) {
  return createElement(FilesTransferDialog, {
    mode: 'copy',
    items: [file('a.txt')],
    sourceFolder: '/srv/data',
    sourceServerId: 's1',
    sourceStyle: 'posix',
    sourceJail: '/srv',
    destinations: [{ serverId: 's2', name: 'Backup', instanceId: 'w2' }],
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
    expect(input.value).toBe('C:\\');
    expect(input.placeholder).toBe('C:\\Backups');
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
    const up = document.querySelector('[aria-label="Up one folder"]') as HTMLButtonElement;
    await click(up);
    expect(document.body.textContent).toContain('Choose a drive and a folder, not the drive list.');
    expect((button('Review…', document.body) as HTMLButtonElement).disabled).toBe(true);
  });
});
