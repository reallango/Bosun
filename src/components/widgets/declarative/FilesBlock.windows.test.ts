/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const h = vi.hoisted(() => ({
  loads: [] as { dataset: string; args: Record<string, string> }[],
  roots: [] as unknown,
  capabilities: {} as unknown,
  listing: {} as unknown,
  calls: [] as { action: string; params: Record<string, unknown> }[],
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/dashboard/widget-size', () => ({ useWidgetSize: () => ({ size: 'md' }) }));

import { FilesBlock } from './FilesBlock';
import { WINDOWS_CAPABILITIES, WINDOWS_JAIL_LISTING, WINDOWS_JAIL_ROOTS, WINDOWS_LISTING, WINDOWS_ROOTS } from '../../../../test/fixtures/files-windows';

const NOTE = 'Not supported on Windows hosts yet';
const action = (id: string, label: string, extra: Record<string, unknown> = {}) => ({
  id, label, permission: 'files.read', result: 'toast', after: 'refresh',
  params: { path: {}, name: {}, paths: {}, to: {}, dir: {}, recursive: {} },
  ...extra,
});
const unavailable = { when: { field: 'platform.family', equals: 'powershell' }, message: NOTE };

const actions = new Map([
  ['open', action('open', 'Open')],
  ['preview', action('preview', 'Preview')],
  ['download', action('download', 'Download')],
  ['edit', action('edit', 'Edit')],
  ['rename', action('rename', 'Rename')],
  ['copy', action('copy', 'Copy')],
  ['move', action('move', 'Move')],
  ['delete', action('delete', 'Delete')],
  ['upload', action('upload', 'Upload')],
  ['new_folder', action('new_folder', 'New folder')],
  ['new_file', action('new_file', 'New file')],
  ['archive_create', action('archive_create', 'Create archive', { unavailable })],
  ['chmod', action('chmod', 'Permissions')],
  ['chown', action('chown', 'Owner')],
  ['chgrp', action('chgrp', 'Group')],
  ['terminal', action('terminal', 'Terminal')],
]);

const block = {
  type: 'files' as const, dataset: 'list', roots: 'roots', capabilities: 'capabilities',
  open: 'open', preview: 'preview', download: 'download', edit: 'edit', rename: 'rename',
  copy: 'copy', move: 'move', delete: 'delete', upload: 'upload',
  newFolder: 'new_folder', newFile: 'new_file',
  actions: ['archive_create', 'chmod', 'chown', 'chgrp', 'terminal'],
  label: 'Files',
};
const ctx = { config: {}, platform: { id: 'windows', family: 'powershell' } } as never;
const ui = {
  serverId: 's1', widgetType: 'files', actions, busy: null,
  allowed: () => true,
  onAction: (a: { id: string }, params: Record<string, unknown>) => { h.calls.push({ action: a.id, params }); },
  onActionWithRow: (a: { id: string }, _row: unknown, params: Record<string, unknown>) => { h.calls.push({ action: a.id, params }); },
  renderView: () => null, onCancelJob: () => undefined,
  loadDataset: async (dataset: string, args: Record<string, string> = {}) => {
    h.loads.push({ dataset, args });
    if (dataset === 'roots') return { ok: true as const, data: h.roots };
    if (dataset === 'capabilities') return { ok: true as const, data: h.capabilities };
    if (dataset === 'list') return { ok: true as const, data: h.listing };
    return { ok: true as const, data: {} };
  },
};

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

async function render() {
  act(() => { root.unmount(); });
  root = createRoot(host);
  act(() => { root.render(createElement(FilesBlock, { block, ctx, ui } as never)); });
  await flush();
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
  await flush();
}

async function contextMenu(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
    await Promise.resolve();
  });
  await flush();
}

async function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

const button = (text: string, scope: ParentNode = host) =>
  Array.from(scope.querySelectorAll('button')).find(b => (b.textContent ?? '').includes(text)) as HTMLButtonElement | undefined;
const row = (name: string) => host.querySelector(`[data-name="${name}"]`) as HTMLElement | null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.loads = [];
  h.calls = [];
  h.roots = WINDOWS_ROOTS;
  h.capabilities = WINDOWS_CAPABILITIES;
  h.listing = WINDOWS_LISTING;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
});

describe('the File Manager on a Windows host', () => {
  it('starts on the first drive and shows link and attribute badges', async () => {
    await render();
    expect((host.querySelector('input[aria-label="Path"]') as HTMLInputElement).value).toBe('C:\\');
    expect(row('Users')).not.toBeNull();
    expect(row('notes.txt')).not.toBeNull();

    const junction = row('Projects')!;
    expect(junction.textContent).toContain('junction');
    expect(junction.textContent).not.toContain('won’t open');

    const outside = row('outside')!;
    expect(outside.textContent).toContain('won’t open');
    expect(outside.getAttribute('aria-disabled')).toBe('true');

    expect(row('readonly.txt')!.textContent).toContain('R');
    expect(row('Windows')).toBeNull();

    const hidden = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await click(hidden);
    expect(row('Windows')!.textContent).toContain('H S');
  });

  it('shows the drives view at a drive root and opens a drive', async () => {
    await render();
    await click(host.querySelector('button[aria-label="Up one folder"]')!);
    expect(host.textContent).toContain('This PC');
    expect(host.textContent).toContain('Local disk');
    expect(host.textContent).toContain('Removable disk');
    expect(host.textContent).toContain('Network drive');
    expect(host.textContent).toContain('100 GB free of 500 GB');
    expect(host.querySelector('.grid-cols-1')).not.toBeNull();
    expect(h.loads.some(load => load.dataset === 'list' && load.args.path === '')).toBe(false);

    await click(host.querySelector('button[aria-label="C: Local disk"]')!);
    expect(h.loads.some(load => load.dataset === 'list' && load.args.path === 'C:\\')).toBe(true);
    expect((host.querySelector('input[aria-label="Path"]') as HTMLInputElement).value).toBe('C:\\');
  });

  it('treats a folder root as a folder shortcut and never lets Up escape it', async () => {
    h.roots = WINDOWS_JAIL_ROOTS;
    h.listing = WINDOWS_JAIL_LISTING;
    await render();
    expect((host.querySelector('input[aria-label="Path"]') as HTMLInputElement).value).toBe('C:\\bosun-sweep-scratch');
    const titled = (title: string) => Array.from(host.querySelectorAll('button')).find(b => b.title === title && b.className.includes('max-w-[12rem]'));
    expect(titled('C:\\')).toBeUndefined();
    expect(titled('C:\\bosun-sweep-scratch')).not.toBeUndefined();

    await click(host.querySelector('button[aria-label="Up one folder"]')!);
    expect(host.textContent).toContain('This PC');
    expect(host.textContent).toContain('Folder shortcut');
    const shortcut = host.querySelector('button[aria-label="bosun-sweep-scratch Folder shortcut"]');
    expect(shortcut).not.toBeNull();
    expect(h.loads.some(load => load.dataset === 'list' && load.args.path === 'C:\\')).toBe(false);

    await click(shortcut!);
    expect((host.querySelector('input[aria-label="Path"]') as HTMLInputElement).value).toBe('C:\\bosun-sweep-scratch');
    await click(host.querySelector('button[aria-label="Up one folder"]')!);
    expect(host.textContent).toContain('Folder shortcut');
    expect(h.loads.some(load => load.dataset === 'list' && load.args.path === 'C:\\')).toBe(false);
  });

  it('enables the write actions and keeps archives and POSIX-only entries unavailable', async () => {
    await render();
    expect(button('Upload')!.disabled).toBe(false);
    expect(button('Upload')!.title).not.toBe(NOTE);
    expect(button('Folder')!.disabled).toBe(false);
    expect(button('Folder')!.title).not.toBe(NOTE);

    await contextMenu(row('notes.txt')!);
    const menu = document.querySelector('[role="menu"]')!;
    expect(button('Rename', menu)!.disabled).toBe(false);
    expect(button('Copy to…', menu)!.disabled).toBe(false);
    expect(button('Move to…', menu)!.disabled).toBe(false);
    expect(button('Delete', menu)!.disabled).toBe(false);
    // Archives are the next phase; the note comes from the action's own availability.
    expect(button('Create archive', menu)!.disabled).toBe(true);
    expect(button('Create archive', menu)!.title).toBe(NOTE);
    // chmod/chown/chgrp, ownership and the terminal have no Windows equivalent and are not offered at all.
    expect(menu.textContent).not.toContain('Permissions');
    expect(menu.textContent).not.toContain('Owner');
    expect(menu.textContent).not.toContain('Group');
    expect(menu.textContent).not.toContain('Open terminal');
  });

  it('sends C:\\ paths for a new folder, a rename, a copy and a delete', async () => {
    await render();
    await click(button('Folder')!);
    await setInput(document.querySelector('[role="dialog"] input') as HTMLInputElement, 'reports');
    await click(button('OK', document)!);
    expect(h.calls.at(-1)).toMatchObject({ action: 'new_folder', params: { dir: 'C:\\', name: 'reports' } });

    await contextMenu(row('notes.txt')!);
    await click(button('Rename', document.querySelector('[role="menu"]')!)!);
    await setInput(document.querySelector('[role="dialog"] input') as HTMLInputElement, 'notes-old.txt');
    await click(button('OK', document)!);
    expect(h.calls.at(-1)).toMatchObject({ action: 'rename', params: { path: 'C:\\notes.txt', to: 'notes-old.txt' } });

    await contextMenu(row('notes.txt')!);
    await click(button('Copy to…', document.querySelector('[role="menu"]')!)!);
    await setInput(document.querySelector('[role="dialog"] input') as HTMLInputElement, 'C:\\Users');
    await click(button('OK', document)!);
    expect(h.calls.at(-1)).toMatchObject({ action: 'copy', params: { path: 'C:\\notes.txt', to: 'C:\\Users' } });

    await contextMenu(row('notes.txt')!);
    await click(button('Delete', document.querySelector('[role="menu"]')!)!);
    expect(h.calls.at(-1)).toMatchObject({ action: 'delete', params: { path: 'C:\\notes.txt', recursive: true } });
  });

  it('opens the file chooser from the upload button', async () => {
    await render();
    const input = host.querySelector('input[type="file"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    let opened = 0;
    const spy = vi.spyOn(input!, 'click').mockImplementation(() => { opened++; });
    await click(button('Upload')!);
    expect(opened).toBe(1);
    spy.mockRestore();
  });

  it('uploads the File itself with a C:\\ destination, so the browser sends a Content-Length', async () => {
    const sent: FakeXhr[] = [];
    class FakeXhr {
      method = '';
      url = '';
      headers: Record<string, string> = {};
      body: unknown = null;
      upload = { onprogress: null as null | ((e: { lengthComputable: boolean; loaded: number }) => void) };
      onload: null | (() => void) = null;
      onerror: null | (() => void) = null;
      onabort: null | (() => void) = null;
      status = 200;
      responseText = '{"ok":true,"data":{"message":"Uploaded notes.txt"}}';
      constructor() { sent.push(this); }
      open(method: string, url: string) { this.method = method; this.url = url; }
      setRequestHeader(name: string, value: string) { this.headers[name] = value; }
      send(body: unknown) { this.body = body; }
      abort() { this.onabort?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    try {
      await render();
      const input = host.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
      });
      await flush();
      expect(sent).toHaveLength(1);
      const xhr = sent[0];
      expect(xhr.method).toBe('PUT');
      expect(xhr.url).toContain('/widget-streams/files/upload');
      const query = new URLSearchParams(xhr.url.split('?')[1]);
      expect(query.get('dir')).toBe('C:\\');
      expect(query.get('name')).toBe('notes.txt');
      // The body is the File: the browser computes Content-Length from it. Nothing is streamed, so no chunked body and
      // no manual Transfer-Encoding, which the Windows script's BOSUN_STREAM_SIZE check depends on.
      expect(xhr.body).toBe(file);
      expect(Object.keys(xhr.headers).map(k => k.toLowerCase())).not.toContain('transfer-encoding');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('mutes links that are outside or broken and explains why they will not open', async () => {
    await render();
    await contextMenu(row('outside')!);
    let menu = document.querySelector('[role="menu"]')!;
    const open = button('Open', menu)!;
    expect(open.disabled).toBe(true);
    expect(open.title).toContain('outside the allowed folder');
    expect(button('Download', menu)!.disabled).toBe(true);

    await act(async () => {
      row('outside')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    expect(host.textContent).toContain('won’t open');

    await contextMenu(row('stale')!);
    menu = document.querySelector('[role="menu"]')!;
    expect(button('Open', menu)!.title).toContain('does not exist');

    const loadsBefore = h.loads.length;
    await act(async () => {
      row('Projects')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    expect(h.loads.slice(loadsBefore).some(load => load.dataset === 'list' && load.args.path === 'C:\\Work\\Projects')).toBe(true);
  });

  it('accepts C:\\ paths in the path box and rejects drive-relative ones', async () => {
    await render();
    const input = host.querySelector('input[aria-label="Path"]') as HTMLInputElement;
    await setInput(input, 'C:\\Windows');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    expect(h.loads.some(load => load.dataset === 'list' && load.args.path === 'C:\\Windows')).toBe(true);

    await setInput(input, 'C:foo');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    await flush();
    expect(host.textContent).toContain('A Windows path needs a backslash after the drive letter');
  });
});
