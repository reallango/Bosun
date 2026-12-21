/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const h = vi.hoisted(() => ({
  loads: [] as { dataset: string; args: Record<string, string> }[],
  roots: [] as unknown,
  capabilities: {} as unknown,
  listing: {} as unknown,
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
  params: { path: {}, name: {}, paths: {}, to: {}, dir: {} },
  ...extra,
});
const unavailable = { when: { field: 'platform.family', equals: 'powershell' }, message: NOTE };

const actions = new Map([
  ['open', action('open', 'Open')],
  ['preview', action('preview', 'Preview')],
  ['download', action('download', 'Download')],
  ['edit', action('edit', 'Edit', { unavailable })],
  ['rename', action('rename', 'Rename', { unavailable })],
  ['copy', action('copy', 'Copy', { unavailable })],
  ['move', action('move', 'Move', { unavailable })],
  ['delete', action('delete', 'Delete', { unavailable })],
  ['upload', action('upload', 'Upload', { unavailable })],
  ['new_folder', action('new_folder', 'New folder', { unavailable })],
  ['new_file', action('new_file', 'New file', { unavailable })],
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
  onAction: () => undefined, onActionWithRow: () => undefined, renderView: () => null, onCancelJob: () => undefined,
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

  it('disables actions the Windows host cannot run instead of failing at click time', async () => {
    await render();
    expect(button('Upload')!.disabled).toBe(true);
    expect(button('Upload')!.title).toBe(NOTE);
    expect(button('Folder')!.disabled).toBe(true);
    expect(button('Folder')!.title).toBe(NOTE);

    await contextMenu(row('notes.txt')!);
    const menu = document.querySelector('[role="menu"]')!;
    expect(button('Rename', menu)!.disabled).toBe(true);
    expect(button('Rename', menu)!.title).toBe(NOTE);
    expect(button('Create archive', menu)!.disabled).toBe(true);
    expect(button('Copy to…', menu)!.disabled).toBe(true);
    expect(menu.textContent).not.toContain('Permissions');
    expect(menu.textContent).not.toContain('Open terminal');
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
