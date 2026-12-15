/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const h = vi.hoisted(() => ({
  bootAllowed: true,
  unraid: true,
  loads: [] as string[],
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/dashboard/widget-size', () => ({ useWidgetSize: () => ({ size: 'md' }) }));

import { FilesBlock } from './FilesBlock';
import { BOOT_BANNER } from '@/lib/widgets/runtime/boot-access';

const action = (id: string, permission: string) => ({ id, label: id, permission, params: {} });
const actions = new Map([
  ['open', action('open', 'files.read')],
  ['preview', action('preview', 'files.read')],
  ['download', action('download', 'files.read')],
  ['preview_boot', action('preview_boot', 'files.boot')],
  ['download_boot', action('download_boot', 'files.boot')],
]);

const block = {
  type: 'files' as const, dataset: 'list', roots: 'roots', capabilities: 'capabilities',
  open: 'open', preview: 'preview', download: 'download', label: 'Files',
  boot: { setting: 'bootAccess', list: 'list_boot', info: 'info_boot', preview: 'preview_boot', download: 'download_boot' },
};
const ctx = (bootAccess: string) => ({ config: { bootAccess } }) as never;
const ui = {
  serverId: 's1', widgetType: 'files', actions, busy: null,
  allowed: (a: { id: string }) => a.id === 'preview_boot' || a.id === 'download_boot' ? h.bootAllowed : true,
  onAction: () => undefined, onActionWithRow: () => undefined, renderView: () => null, onCancelJob: () => undefined,
  loadDataset: async (dataset: string) => {
    h.loads.push(dataset);
    if (dataset === 'roots') return { ok: true as const, data: { roots: [{ name: 'Home', path: '/home' }] } };
    if (dataset === 'capabilities') return { ok: true as const, data: { unraid: h.unraid } };
    return { ok: true as const, data: { path: '/', items: [] } };
  },
};

let host: HTMLDivElement;
let root: Root;

async function render(bootAccess = 'true') {
  act(() => { root.unmount(); });
  root = createRoot(host);
  act(() => { root.render(createElement(FilesBlock, { block, ctx: ctx(bootAccess), ui } as never)); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.bootAllowed = true;
  h.unraid = true;
  h.loads = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
});

describe('the flash drive place in the File Manager', () => {
  it('offers Flash (/boot) only with the permission and the widget setting', async () => {
    await render('true');
    expect(host.textContent).toContain('Flash (/boot)');

    h.bootAllowed = false;
    await render('true');
    expect(host.textContent).not.toContain('Flash (/boot)');

    h.bootAllowed = true;
    await render('false');
    expect(host.textContent).not.toContain('Flash (/boot)');

    h.unraid = false;
    await render('true');
    expect(host.textContent).not.toContain('Flash (/boot)');
  });

  it('shows the persistent banner and lists /boot through list_boot once opened', async () => {
    await render('true');
    const flash = host.querySelector('button[title="/boot"]') as HTMLButtonElement | null;
    expect(flash).not.toBeNull();
    await act(async () => { flash!.click(); await Promise.resolve(); });
    expect(h.loads).toContain('list_boot');
    expect(host.textContent).toContain(BOOT_BANNER);
  });
});
